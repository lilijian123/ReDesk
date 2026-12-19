import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Transport } from '../src/lib/contracts.ts'

const [program, ...parameters] = process.argv.slice(2)
if (!program) throw new Error('Provide a Linux sidecar binary or a Python command with entry.py.')
const root = await mkdtemp(join(tmpdir(),'redesk-sidecar-test-'))
const scan = join(root, 'scan')
await mkdir(scan)
await mkdir(join(scan,'__pycache__'))
const path = join(scan, '__pycache__', 'demo.pyc')
await writeFile(path, 'temporary log')
const child = spawn(program, [...parameters,'--settings-dir',join(root,'settings'),'--host-pid',String(process.pid)],{
  env:{...process.env, XDG_DATA_HOME:join(root,'data'), TMPDIR:root},stdio:['pipe','pipe','inherit'],
})
const exited = once(child,'exit')
const messages = createInterface({input:child.stdout})[Symbol.asyncIterator]()
let id = 0
let receivedStatePush = false
let fullFrames = 0
let streamErrors = 0
let receivedDelta = false
let lastDemoBytes = 0
let unreadableSessions = 0
const incremental = process.env.REDESK_STATE_STREAM==='1'
let signalTarget: ChildProcess | undefined
let iconTarget: ChildProcess | undefined
async function call(action:string,payload:object={}) {
  child.stdin.write(JSON.stringify({id:++id,action,payload})+'\n')
  while (true) {
    const message = await messages.next()
    assert.equal(message.done,false,'Sidecar closed before reply')
    const value = JSON.parse(message.value as string)
    if (value.event === 'python-state') {
      assert.ok(value.payload.files?.workspaces)
      receivedStatePush = true
      fullFrames++
      unreadableSessions=value.payload.long_trace?.unreadable_sessions ?? 0
      continue
    }
    if (value.event === 'python-stream-error') {
      assert.ok(incremental && receivedStatePush && typeof value.payload==='string')
      streamErrors++
      continue
    }
    if (value.event === 'python-delta') {
      assert.ok(incremental && receivedStatePush,'incremental events follow the initial state')
      assert.ok(value.payload.length>0)
      for (const [segments,replacement] of value.payload) {
        assert.ok(Array.isArray(segments) && segments.length>=1 && segments.length<=5)
        if (segments.length===1 && segments[0]==='demo') lastDemoBytes=replacement.log_bytes
        if (segments.length===1 && segments[0]==='long_trace') unreadableSessions=replacement.unreadable_sessions ?? 0
      }
      receivedDelta = true
      continue
    }
    assert.equal(value.id,id)
    return value.reply
  }
}
async function data(action:string,payload:object={}) {
  const reply = await call(action,payload)
  assert.equal(reply.ok,true,reply.error)
  return reply.data
}
const desktop: Transport = (action, ...args) => data(action, args[0])

try {
  const boot = await data('bootstrap')
  assert.equal(boot.platform,'Linux')
  assert.equal(boot.has_key,false)
  const tools = await desktop('system_tools')
  assert.deepEqual(Object.keys(tools).sort(),['blktrace','filefrag','fio','perf','python3-apt'])
  assert.ok(Object.values(tools).every(status=>['ready','missing','unusable'].includes(status)))
  assert.equal((await desktop('settings_save',{long_trace_min_free_mib:3072})).long_trace_min_free_mib,3072)
  assert.equal((await desktop('bootstrap')).long_trace_min_free_mib,3072)
  assert.equal(await desktop('cleanup_directory_check',{path:scan}),scan)
  assert.equal((await desktop('ai_cancel')).busy,false)

  const draft = {name:'Smoke rule', dimension:'name', value:'redesk-smoke-target', limits:{cpu_weight:50}} as const
  const rule = await desktop('process_limit_rule_save', draft)
  assert.equal(rule.dimension,draft.dimension)
  assert.equal(rule.limits.cpu_weight,50)
  const updated = await desktop('process_limit_rule_save',{...draft,id:rule.id,limits:{cpu_weight:80}})
  assert.equal(updated.id,rule.id)
  assert.deepEqual(await desktop('process_limit_rules'),[updated])
  assert.equal(await desktop('process_limit_rule_delete',{id:rule.id}),null)
  assert.deepEqual(await desktop('process_limit_rules'),[])

  const firstGuard = (await desktop('state')).control.pressure_guard
  assert.equal(firstGuard?.config.enabled,false)
  assert.equal(firstGuard?.config.mode,'shadow')
  const legacyGuard = {enabled:false,threshold:9,low_priority:['worker'],allowlist:['systemd']}
  const guard = {...legacyGuard,mode:'shadow' as const}
  assert.deepEqual(await desktop('pressure_guard_save',legacyGuard),guard)
  assert.deepEqual((await desktop('state')).control.pressure_guard?.config,guard)
  const observing = {...guard,enabled:true}
  assert.deepEqual(await desktop('pressure_guard_save',observing),observing)
  const observed = (await desktop('state')).control.pressure_guard
  assert.deepEqual(observed?.config,observing)
  assert.equal(observed?.active,null,'shadow never reports a live group limit')
  assert.equal(await desktop('pressure_guard_restore'),null)
  await desktop('pressure_guard_save',guard)
  assert.equal(await desktop('deps_residues'),null)
  assert.deepEqual(await desktop('directory_growth'),{events:[],error:''})
  assert.match((await call('directory_growth_preview',{event_id:'unknown',path})).error,/已失效/)

  if (process.env.REDESK_NATIVE_MONITOR) {
    const monitored = join(root,'monitored')
    await mkdir(monitored)
    const quota = await desktop('directory_add',{path:monitored,limit_bytes:1024**3})
    for (let attempt=0;attempt<80;attempt++) {
      const entry = (await desktop('state')).directories.roots.find(item=>item.id===quota.id)
      if (entry?.bytes===0) break
      assert.notEqual(attempt,79,'initial directory snapshot should finish')
      await sleep(100)
    }
    const grown = join(monitored,'growth.tmp')
    const growth = 501*1024**2
    await writeFile(grown,'')
    await truncate(grown,growth)
    for (let attempt=0;attempt<80;attempt++) {
      const {events} = await desktop('directory_growth')
      const event = events.find(item=>item.root_id===quota.id)
      if (event) {
        assert.equal(event.growth_bytes,growth)
        assert.equal(event.files[0].path,grown)
        break
      }
      assert.notEqual(attempt,79,'recursive watcher should publish the growth event')
      await sleep(100)
    }
    for (let attempt=0;attempt<30;attempt++) {
      const {supported,events} = await desktop('incident_replay')
      assert.equal(supported,true)
      const replay = events.find(item=>item.growth?.path===monitored)
      if (replay) {
        assert.equal(replay.kind,'directory')
        assert.equal(replay.growth?.growth_bytes,growth)
        assert.ok(replay.samples.length>0)
        assert.ok(replay.pending)
        break
      }
      assert.notEqual(attempt,29,'growth event should reach the native replay')
      await sleep(100)
    }
    await desktop('directory_remove',{id:quota.id})
    assert.equal((await desktop('directory_growth')).events.length,1)
  }

  async function scanWorkspace(workspace:string) {
    await data('scan',{workspace,roots:[scan],kind:'folder',minimum:1})
    for (let attempt=0;attempt<100;attempt++) {
      const {files} = await data('state')
      const work = files.workspaces[workspace]
      if (!work.busy && !work.duplicates.busy) {
        assert.equal(work.errors.length,0,JSON.stringify(work.errors))
        return
      }
      await sleep(50)
    }
    assert.fail(workspace+' scan did not complete')
  }

  await scanWorkspace('cleanup')
  const fileTarget = {
    workspace:'cleanup',tool:'cleanup',
    generation:(await desktop('state')).files.workspaces.cleanup.generation,
    id:(await data('file_rows',{workspace:'cleanup'})).rows[0].id,
  } as const
  assert.deepEqual(await desktop('file_exclusions'),[])
  assert.equal((await call('ai',{mode:'cleanup',file:fileTarget})).ok,false,'missing credentials')
  assert.equal((await call('file_reveal',fileTarget)).ok,false,'require confirmation')
  assert.equal((await call('file_exclude',{...fileTarget,path,confirmed:true})).ok,false,'reject caller paths')
  assert.deepEqual(await desktop('file_exclude',{...fileTarget,confirmed:true}),[path])
  await scanWorkspace('cleanup')
  assert.equal((await data('file_rows',{workspace:'cleanup'})).rows.length,0)
  assert.equal((await call('file_exclude',{...fileTarget,confirmed:true})).ok,false,'reject stale scan')
  assert.deepEqual(await desktop('file_include',{path,confirmed:true}),[])
  assert.equal(await readFile(path,'utf8'),'temporary log')
  await scanWorkspace('cleanup')
  const pressure = (await desktop('state')).memory.pressure
  if (pressure?.memory) {
    assert.equal(typeof pressure.memory.some,'number')
    assert.equal(typeof pressure.memory.full,'number')
  }
  const files = await data('file_rows',{workspace:'cleanup'})
  assert.equal(files.rows.length,1, JSON.stringify(await data('state')))
  const inputs = await data('_cleanup_preview_native',{workspace:'cleanup',tool:'cleanup',ids:[files.rows[0].id]})
  assert.equal(inputs._estimate_inputs.length,1)
  assert.equal(inputs._estimate_inputs[0].path,path)
  assert.ok(inputs._estimate_inputs[0].inode>0)
  const preview = await data('cleanup_preview',{workspace:'cleanup',tool:'cleanup',ids:[files.rows[0].id]})
  assert.equal(preview._estimate_inputs,undefined)
  assert.equal(preview.files[0].path,path)
  await writeFile(path,'file changed after preview and should stay in place')
  const report = await data('cleanup_execute',{workspace:'cleanup',token:preview.token,confirm_medium:true})
  assert.equal(report.success,0)
  assert.equal(await readFile(path,'utf8'),'file changed after preview and should stay in place')
  assert.equal((await data('reports',{workspace:'cleanup'})).length,1)
  assert.equal((await call('cleanup_execute',{workspace:'cleanup',token:preview.token})).ok,false)

  await scanWorkspace('matrix')
  const overview = await desktop('matrix',{workspace:'matrix',scope:'',relative:''})
  const relative = overview.nodes[0].relative
  const {nodes,generation,breadcrumbs} = await desktop('matrix',{workspace:'matrix',scope:'',relative})
  assert.equal(breadcrumbs.at(-1)?.relative,relative)
  const node = nodes[0]
  const target = {scope:'',relative,generation,id:node.id}
  assert.equal(node.path,join(scan,'__pycache__'))
  assert.equal((await desktop('matrix_vault_preview',target)).files[0].path,node.path)
  assert.deepEqual(await desktop('matrix_exclude',target),[node.path])
  assert.deepEqual(await desktop('matrix_exclusions'),[node.path])
  assert.deepEqual(await desktop('matrix_include',{path:node.path}),[])
  await scanWorkspace('duplicates')
  await data('duplicates',{workspace:'duplicates',scope:'',minimum:1})
  await data('scan',{workspace:'cleanup',roots:['/usr/share/dpkg'],kind:'folder'})
  for (let attempt=0;attempt<100;attempt++) {
    const work = (await data('state')).files.workspaces.cleanup
    if (!work.busy) {
      assert.equal(work.errors.length,0,JSON.stringify(work.errors))
      assert.ok(work.metrics.files>0)
      break
    }
    assert.notEqual(attempt,99,'system helper should complete')
    await sleep(50)
  }
  const applications = join(root,'data','applications')
  await mkdir(applications,{recursive:true})
  const iconPath = join(root,'process-test.svg')
  await writeFile(iconPath,'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>')
  await writeFile(join(applications,'redesk-test-sleep.desktop'),
    `[Desktop Entry]\nType=Application\nName=ReDesk test process\nExec=/usr/bin/sleep 30\nIcon=${iconPath}\n`)
  iconTarget = spawn('/usr/bin/sleep',['30'])
  for (let attempt=0;attempt<100;attempt++) {
    const result=await data('process_rows',{query:String(iconTarget.pid)})
    const row=result.rows.find((item:{key:[number,number]})=>item.key[0]===iconTarget?.pid)
    if (row) {
      const icons=await data('process_icons',{keys:[row.key]})
      if (!icons.pending) {
        assert.match(String(Object.values(icons.icons)[0]),/^data:image\/svg\+xml;base64,/)
        break
      }
    }
    assert.notEqual(attempt,99,'desktop entry icon should load')
    await sleep(75)
  }
  iconTarget.kill()

  const longTrace = join(root,'settings','long-traces')
  const output = join(root,'raw-trace')
  await mkdir(longTrace,{recursive:true})
  await mkdir(output)
  const sessionId = '1'.repeat(32)
  const rawPath = join(output,'capture.blktrace')
  const raw = Buffer.alloc(48)
  raw.writeUInt32LE(0x65617407,0)
  raw.writeUInt32LE(1,4)
  raw.writeBigUInt64LE(9000n,8)
  raw.writeBigUInt64LE(128n,16)
  raw.writeUInt32LE(4096,24)
  raw.writeUInt32LE((1<<16)|7,28)
  raw.writeUInt32LE(8<<20,36)
  await writeFile(rawPath,raw)
  await writeFile(join(longTrace,sessionId+'.json'),JSON.stringify({
    id:sessionId,started_at:Date.now()/1000,status:'stopped',dropped:0,bytes_written:raw.length,
    directory:output,raw_path:rawPath,_device_numbers:{'/dev/sda':8<<20},export:{status:'idle'},
  }))
  assert.equal((await data('state')).long_trace.sessions[0].id,sessionId)
  assert.equal((await desktop('long_trace_stop',{id:sessionId})).sessions[0].status,'stopped')
  const fioTarget = {id:sessionId,device:'/dev/sda'}
  const profile = await desktop('long_trace_fio_profile',fioTarget)
  assert.equal(profile.device,fioTarget.device)
  assert.equal(profile.requests,1)
  assert.equal(profile.rw,'randread')
  assert.match(await desktop('long_trace_fio_text',{...fioTarget,directory:output}),/^rw=randread$/m)
  assert.equal((await desktop('long_trace_convert',{id:sessionId})).sessions[0].id,sessionId)
  for(let attempt=0;attempt<400;attempt++) {
    const conversion=(await data('state')).long_trace.sessions[0].export
    if(conversion.status==='done') {
      assert.equal(await readFile(join(output,'sda.trace'),'utf8'),'0 0 128 8 1\n')
      break
    }
    assert.equal(conversion.status,'running',conversion.error)
    assert.notEqual(attempt,399,'long trace conversion should complete')
    await sleep(50)
  }
  const missingPurgePhrase=await call('vault_purge',{ids:['test'],confirmed:true})
  assert.equal(missingPurgePhrase.ok,false)
  assert.match(missingPurgePhrase.error,/输入/)

  const host = await call('process_stop',{key:[process.pid,1],confirmed:true})
  assert.equal(host.ok,false)
  assert.match(host.error,/ReDesk 宿主/)
  const protectedLimit = await call('process_limit_apply',{key:[process.pid,1],confirmed:true,cpu_cores:1})
  assert.equal(protectedLimit.ok,false)
  assert.match(protectedLimit.error,/ReDesk 宿主/)

  signalTarget = spawn('/usr/bin/python3', ['-c', 'import signal,sys; signal.signal(signal.SIGTERM, lambda *_: sys.exit(26)); print("ready", flush=True); signal.pause()'])
  const targetExited = once(signalTarget,'exit')
  await once(signalTarget.stdout!, 'data')
  const pid = signalTarget.pid!
  let targetKey: [number,number] | undefined
  for (let attempt=0;attempt<40 && !targetKey;attempt++) {
    const candidates = await data('process_rows',{query:String(pid)})
    targetKey = candidates.rows.find((item:{key:[number,number]})=>item.key[0]===pid)?.key
    if (!targetKey) await sleep(100)
  }
  assert.ok(targetKey, 'test process appeared in the sampler')
  await data('long_trace_devices',{key:targetKey})
  const capture = {pid, devices:[], directory:root, options:{}}
  // 空设备列表让请求在身份校验后停止，不会启动整盘采集。
  for (const payload of [capture, {...capture,created:null}, {...capture,created:targetKey[1]}]) {
    assert.match((await call('long_trace_start',payload)).error,/请选择要采集的块设备/)
  }
  assert.match((await call('long_trace_start',{...capture,created:targetKey[1]+1})).error,/PID 已被复用/)
  assert.equal((await call('process_select',{key:[pid,targetKey[1]+60]})).ok,false)
  await data('process_select',{key:targetKey})
  assert.equal((await call('process_stop',{key:targetKey,confirmed:false})).ok,false)
  await data('process_stop',{key:targetKey,confirmed:true,force:true,descendants:true})
  assert.deepEqual(await targetExited,[26,null], 'bridge only sends SIGTERM despite supplied legacy flags')

  const demo = await data('demo',{enabled:true})
  assert.equal(demo.running,true)
  assert.equal(typeof demo.log_bytes,'number')
  await sleep(2500)
  assert.match(await readFile(join(demo.path,'运行日志.log'),'utf8'),/demo data/)
  const liveDemo = await data('state')
  assert.equal(liveDemo.demo.path,demo.path)
  assert.ok(liveDemo.demo.log_bytes>1024,'demo reports real log growth')
  const suggested = await data('cleanup_preview',{ids:{recommended:true}})
  assert.deepEqual(suggested.files,[{path:join(demo.path,'演示缓存.tmp'),bytes:8*1024**2}])
  await data('demo',{enabled:false})
  const endedDemo = (await data('state')).demo
  assert.equal(endedDemo.running,false)
  assert.ok(endedDemo.log_bytes>=liveDemo.demo.log_bytes)
  await sleep(2200)
  assert.equal((await data('state')).demo.log_bytes,endedDemo.log_bytes,'stopped demo no longer writes')
  assert.equal(receivedStatePush,true,'Sidecar emits unsolicited progress snapshots')
  if (incremental) {
    assert.ok(receivedDelta,'Sidecar emitted differential updates')
    assert.equal(lastDemoBytes,endedDemo.log_bytes,'demo updates reached the streamed state')
    const original = fullFrames
    await data('state',{refresh_stream:true})
    for(let attempt=0;attempt<30 && fullFrames===original;attempt++) {
      await sleep(50)
      await data('bootstrap')
    }
    assert.ok(fullFrames>original,'after a lost frame the publisher establishes a fresh delta baseline')
    assert.equal(streamErrors,0)
    // A corrupt historical record is isolated; healthy state must keep streaming.
    const corrupt = join(longTrace,'2'.repeat(32)+'.json')
    await writeFile(corrupt,'{"incomplete":')
    try {
      for (let attempt=0;attempt<30 && !unreadableSessions;attempt++) {
        await sleep(60)
        await data('bootstrap')
      }
      assert.equal(unreadableSessions,1)
      const current = (await data('state')).long_trace
      assert.equal(current.unreadable_sessions,1)
      assert.deepEqual(current.sessions.map((item:{id:string})=>item.id),[sessionId])
      assert.equal(streamErrors,0)
    } finally {
      await rm(corrupt,{force:true})
    }
    for (let attempt=0;attempt<40 && unreadableSessions;attempt++) {
      await sleep(60)
      await data('bootstrap')
    }
    assert.equal(unreadableSessions,0,'the warning clears after the record is removed')
    assert.equal(streamErrors,0)
  }
  await data('_stop_sidecar')
  child.stdin.end()
  assert.deepEqual(await exited,[0,null])
  console.log('Linux sidecar passed: bootstrap, rules, pressure guard, residue and growth requests, scan and matrix exclusions, fio export, detached MQSim conversion, PID/SIGTERM boundary, demo lifecycle, state events and shutdown.')
} finally {
  if (iconTarget?.exitCode===null && iconTarget.signalCode===null) iconTarget.kill()
  if (signalTarget?.exitCode===null && signalTarget.signalCode===null) signalTarget.kill()
  child.stdin.end()
  if (child.exitCode===null && child.signalCode===null) child.kill()
  await exited.catch(()=>undefined)
  await rm(root,{recursive:true,force:true})
}
