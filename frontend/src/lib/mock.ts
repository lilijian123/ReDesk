import type { Action, Boot, Dependency, DesktopState, FioProfile, FileRow, FileState, GrowthEvent, Key, LimitRule, LimitRuleDraft, MatrixTarget, LongTraceSession, PressureGuardConfig, Preview, Receipt, Residues, Root, TraceFeatures, Transport, VaultPreview, Workspace } from './contracts'

const sample: FileRow = {id:'demo-log', name:'sample.log', path:'/home/demo/Downloads/sample.log', bytes:16384, risk:'low', reason:'演示日志', readonly:false, group:'logs'}
const key: Key = [4242, 1700000000]
const captureFreeBytes = 18*1024**3
function demoFeatures(reads:number,writes:number):TraceFeatures {
  return {reads,writes,sizes:[reads,writes,0,0],queue_depth:{'8:0':{
    basis:'D',window_seconds:1,avg_qd:1.25,max_qd:3,matched:reads+writes,
    unmatched_starts:0,unmatched_completions:0,late_events:0,
    windows:[{seconds:0,avg_qd:1,max_qd:2},{seconds:1,avg_qd:1.5,max_qd:3}],
  }},lba:[
    {seconds:0,device:'8:0',sector:'128',read:true},
    {seconds:1,device:'8:0',sector:'256',read:false},
  ]}
}
const emptyFile = (): FileState => ({generation:0, busy:false, roots:[], status:'等待扫描', errors:[], duplicates:{busy:false, job:0, complete:false}})

export function createMock(): Transport {
  const boot: Boot = {theme:'light', model:'deepseek-chat', models:['deepseek-chat','deepseek-reasoner'], has_key:false, settings_error:'', long_trace_min_free_mib:2048, platform:'Linux', home:'/home/demo', app_sources:['桌面应用','Snap应用','Flatpak应用','便携候选']}
  const state: DesktopState = {
    long_trace:{sessions:[]},
    python_environments:{job_id:'',generation:0,busy:false,phase:'idle',files_seen:0,skipped:0,total:0,errors:[]},
    files:{workspaces:{cleanup:emptyFile(), large:emptyFile(), duplicates:emptyFile(), matrix:emptyFile()}},
    memory:{selected:null, total:8*1024**3, available:4*1024**3, percent:50, process_count:1,pressure:{
      memory:{some:1.3,full:0.2},io:{some:3.0,full:0.8},
      swap:{total_bytes:2*1024**3,used_bytes:128*1024**2},
      zram:{devices:1,capacity_bytes:2*1024**3,logical_bytes:128*1024**2,memory_bytes:49*1024**2},
    }},
    apps:{busy:false, generation:0, stage:'等待扫描'},
    dependencies:{busy:false, generation:0},
    directories:{generation:0, roots:[], vault:[], growth_latest:null},
    control:{capabilities:{available:true,cpu:true,memory:true,io:true, devices:[{id:'8:0',label:'8:0'}]},managed:[],
      pressure_guard:{config:{enabled:false,threshold:10,low_priority:[],allowlist:[]},active:null,paused:false,events:[],message:''}},
    ai:{busy:false}, demo:{running:false,path:''},
  }
  const rows: Partial<Record<Workspace, FileRow[]>> = {}
  const reports: Partial<Record<Workspace, Receipt[]>> = {}
  const previews: Partial<Record<Workspace, Preview>> = {}
  const ruleStorage = 'redesk-preview-limit-rules'
  const storage = typeof window === 'undefined' ? undefined : window.localStorage
  const reserveStorage = 'redesk-preview-capture-reserve-mib'
  boot.long_trace_min_free_mib = Number(storage?.getItem(reserveStorage) ?? boot.long_trace_min_free_mib)
  let rules: LimitRule[] = JSON.parse(storage?.getItem(ruleStorage) ?? '[]')
  let manualLimit: boolean | undefined
  const exclusionStorage = 'redesk-preview-matrix-exclusions'
  let matrixExclusions: string[] = JSON.parse(storage?.getItem(exclusionStorage)??'[]')
  const matrixFolder = '/home/demo/Downloads/example'
  const matrixFile = matrixFolder+'/sample.log'
  function matrixPath(data:MatrixTarget) {
    if (data.generation!==state.files.workspaces.matrix.generation) throw new Error('矩阵结果已更新，请重新选择')
    if (data.id==='demo-folder' && data.relative==='demo-root') return matrixFolder
    if (data.id==='demo-file' && data.relative==='demo-folder') return matrixFile
    throw new Error('只能操作当前矩阵中的实际文件或子目录')
  }
  function ruleState() {
    const processName = 'redesk-demo'
    const executable = '/usr/bin/redesk-demo'
    const command = executable + ' --demo'
    const match = [...rules].reverse().sort((a,b)=>
      ['cmdline','name','exe'].indexOf(b.dimension)-['cmdline','name','exe'].indexOf(a.dimension)
      || b.updated_at-a.updated_at).find((rule)=>
      rule.dimension==='exe' ? rule.value===executable :
      rule.dimension==='name' ? rule.value===processName : command.includes(rule.value))
    if (manualLimit !== undefined) state.control.managed = [{key,active:manualLimit,rule:null}]
    else state.control.managed = match ? [{key,active:true,rule:{id:match.id,name:match.name,
      dimension:match.dimension,updated_at:match.updated_at}}] : []
  }
  let serial = 0
  const apt: Dependency = {id:'apt:demo',name:'demo-tools',source:'APT',config_only:false,orphan:true,keep:false,
    uninstall_available:true,dependency_status:'known',dependencies:[],reverse_dependencies:[]}
  const packages = new Map<string, Dependency>([[apt.id,apt]])
  let residues: Residues | null = null
  let packagePlan: {token:string;id:string;purge:boolean} | null = null
  let vaultPlan: VaultPreview | null = null
  const growthEvents: GrowthEvent[] = []
  const makeVaultPlan = (paths:string[]) => {
    vaultPlan = {token:'vault-'+ ++serial,files:paths.map((path)=>({path,bytes:sample.bytes}))}
    return vaultPlan
  }
  function dispatch(action: Action, data: Record<string, unknown>): unknown {
    const workspace = (data.workspace ?? 'cleanup') as Workspace
    const file = state.files.workspaces[workspace]
    const results = rows[workspace] ?? []
    const pagination = <T,>(items: T[]) => {
      const offset = Number(data.offset ?? 0)
      return {rows:items.slice(offset, offset + Number(data.limit ?? 100)), total:items.length}
    }
    switch (action) {
      case 'bootstrap': return boot
      case 'python_env_start':
        state.python_environments = {...state.python_environments,job_id:'mock-environment',
          generation:state.python_environments.generation+1,phase:'done'}
        return state.python_environments
      case 'python_env_cancel': return state.python_environments
      case 'python_env_rows': return {total:0,rows:[]}
      case 'python_env_preview': case 'python_env_recycle': throw new Error('浏览器示例没有可回收的 Python 环境')
      case 'state': {
        ruleState()
        for (const active of state.long_trace.sessions) {
          if (active.status!=='running') continue
          const elapsed = Math.floor(Date.now()/1000-(active.started_at??0))
          if (elapsed<1 || elapsed<=(active.samples.at(-1)?.elapsed_seconds??0)) continue
          active.read_count+=14+(elapsed%5)*3
          active.write_count+=7+(elapsed%4)
          active.read_bytes=active.read_count*4096
          active.write_bytes=active.write_count*4096
          active.bytes_written=(active.read_count+active.write_count)*48
          active.features=demoFeatures(active.read_count,active.write_count)
          active.free_bytes=captureFreeBytes-active.bytes_written
          if (active.free_bytes<=(active.options.min_free_bytes??0)) {
            Object.assign(active,{status:'stopped',reason:'low_disk',ended_at:Date.now()/1000})
          }
          active.samples=[...active.samples,{elapsed_seconds:elapsed,read_count:active.read_count,
            write_count:active.write_count,read_bytes:active.read_bytes,write_bytes:active.write_bytes}].slice(-180)
        }
        return state
      }
      case 'long_trace_devices': return [{path:'/dev/sda',label:'演示磁盘 · 128 GiB',suggested:true}]
      case 'long_trace_start': {
        if (state.long_trace.sessions.some((item)=>item.status==='running')) throw new Error('已有采集正在运行')
        const minimum = boot.long_trace_min_free_mib * 1024**2
        const requested = data.options as LongTraceSession['options']
        const options = {...requested,min_free_bytes:Math.max(minimum,requested.min_free_bytes??minimum)}
        if (captureFreeBytes<=options.min_free_bytes) throw new Error('保存目录所在分区的空间低于停止阈值')
        const id='capture-'+ ++serial
        const session: LongTraceSession = {
          id,pid:typeof data.pid==='number'?data.pid:null,created:typeof data.created==='number'?data.created:null,
          devices:data.devices as string[],directory:String(data.directory)+'/'+id,raw_path:String(data.directory)+'/'+id+'/capture.blktrace',options,
          status:'running',started_at:Date.now()/1000,ended_at:null,reason:null,bytes_written:0,
          read_count:0,write_count:0,read_bytes:0,write_bytes:0,dropped:0,free_bytes:captureFreeBytes,
          target_alive:typeof data.pid==='number'?true:null,samples:[],error:null,
          export:{status:'idle',processed_bytes:0,total_bytes:0,rows:0,path:'',paths:[],error:null},
        }
        state.long_trace.sessions.unshift(session)
        return state.long_trace
      }
      case 'long_trace_fio_profile':
      case 'long_trace_fio_text': {
        const session=state.long_trace.sessions.find((item)=>item.id===data.id)
        if (!session || session.status!=='stopped' || !session.devices.includes(String(data.device)) || !session.bytes_written)
          throw new Error('所选会话没有可用于 fio 的已停止采集')
        const requests=session.read_count+session.write_count
        const read=100*session.read_count/requests
        const profile:FioProfile={device:String(data.device),requests,read_percent:read,rwmixread:Math.round(read),
          rw:'randrw',sequential_percent:25,percentage_random:75,compared_pairs:requests-1,late_requests:0,
          block_sizes:[{bytes:4096,requests}],fio_block_sizes:[{bytes:4096,percent:100}],
          avg_iodepth:1.25,depth_basis:'D',iodepth:1,size_bytes:1024**3,runtime_seconds:30}
        if (action==='long_trace_fio_profile') return profile
        if (typeof data.directory!=='string' || !data.directory.startsWith('/') || /[\r\n:#;$]/.test(data.directory))
          throw new Error('请选择有效的测试目录')
        return ['[global]','ioengine=libaio','direct=1','numjobs=1','directory='+data.directory,
          'filename_format=redesk-fio-demo-'+crypto.randomUUID()+'.$jobnum.$filenum','rw=randrw',
          'percentage_random=75','rwmixread='+profile.rwmixread,'bssplit=4096/100','iodepth=1','size=1g',
          'runtime=30','time_based=1','unlink=1','','[redesk-workload]',''].join('\n')
      }
      case 'long_trace_stop': case 'long_trace_convert': case 'long_trace_open': {
        const session = state.long_trace.sessions.find((value)=>value.id===data.id)
        if (!session) throw new Error('采集会话不存在')
        if (action==='long_trace_stop') Object.assign(session,{status:'stopped',ended_at:Date.now()/1000,reason:'manual'})
        if (action==='long_trace_convert') {
          const path=session.directory+'/sda.trace'
          session.export={status:'done',processed_bytes:session.bytes_written,total_bytes:session.bytes_written,
            rows:session.read_count+session.write_count,path,paths:[path],error:null}
        }
        if (action==='long_trace_open') return {path:session.directory}
        return state.long_trace
      }
      case 'scan':
        file.roots = data.roots as string[]
        file.generation++
        file.status = '扫描完成'
        file.progress={done:1,total:1,stage:'完成',skipped:0}
        file.metrics={files:1,bytes:sample.bytes,completed:true,targets:file.roots.length}
        rows[workspace] = [sample]
        delete previews[workspace]
        return file
      case 'file_groups': return results.length && (!data.category || data.category==='cleanable') ? [{id:'logs',name:'日志',count:1,bytes:sample.bytes,risk:'low',reason:sample.reason,category:'cleanable',recommended:true,keep_one:false}] : []
      case 'file_rows': return pagination(results.filter((row) => row.path.includes(String(data.query ?? ''))
        && (!data.risk || data.risk===row.risk) && (!data.category || data.category==='cleanable')
        && (!data.group || data.group===row.group) && row.bytes>=Number(data.minimum??0)))
      case 'matrix': {
        const relative = String(data.relative??'')
        const breadcrumbs = [{relative:'',name:'所有位置'}]
        if (relative) breadcrumbs.push({relative:'demo-root',name:'Downloads'})
        if (relative==='demo-folder') breadcrumbs.push({relative,name:'example'})
        const catalogue: Record<string, {id:string;name:string;path:string|null;relative:string;directory:boolean}[]> = {
          '': [{id:'demo-root',name:'Downloads',path:null,relative:'demo-root',directory:true}],
          'demo-root': [{id:'demo-folder',name:'example',path:matrixFolder,relative:'demo-folder',directory:true}],
          'demo-folder': [{id:'demo-file',name:'sample.log',path:matrixFile,relative:'',directory:false}],
        }
        const nodes = (catalogue[relative]??[]).filter((node)=>!node.path || (!matrixExclusions.includes(node.path)
          && !state.directories.vault.some((item)=>item.original===node.path && item.status==='vaulted')))
        return {relative,breadcrumbs,generation:file.generation,nodes:nodes.map((node)=>({
          ...node,bytes:sample.bytes,count:1,share:1,modified_ns:1700000000000000000,
        }))}
      }
      case 'matrix_vault_preview': return makeVaultPlan([matrixPath(data as MatrixTarget)])
      case 'matrix_exclusions': return matrixExclusions
      case 'matrix_exclude': {
        const path = matrixPath(data as MatrixTarget)
        matrixExclusions = [...new Set([...matrixExclusions,path])]
        storage?.setItem(exclusionStorage, JSON.stringify(matrixExclusions))
        return matrixExclusions
      }
      case 'matrix_include':
        matrixExclusions = matrixExclusions.filter((path)=>path!==data.path)
        storage?.setItem(exclusionStorage, JSON.stringify(matrixExclusions))
        return matrixExclusions
      case 'duplicates': file.duplicates = {job:file.duplicates.job+1,complete:true,busy:false}; return file
      case 'cleanup_preview': {
        const selection = data.ids as string[] | {recommended?:boolean;groups?:string[]}
        const ids = Array.isArray(selection) ? selection : results.filter((row)=>selection.recommended||selection.groups?.includes(row.group)).map((row)=>row.id)
        if (!ids.length || !ids.every((id) => results.some((row) => row.id === id))) throw new Error('请选择已扫描文件')
        const preview = {token:'mock-' + ++serial,count:1,bytes:sample.bytes,medium:false,files:[sample],notes:[{name:'日志',risk:'low',reason:sample.reason}]}
        previews[workspace] = preview
        return preview
      }
      case 'cleanup_execute': {
        const preview = previews[workspace]
        if (!preview || preview.token !== data.token) throw new Error('清理预览已失效，请重新预览')
        delete previews[workspace]
        rows[workspace] = []
        file.generation++
        const report = {timestamp:Date.now()/1000,success:1,failed:0,skipped:0,bytes:sample.bytes,message:'已移入回收站 1 项',results:[{path:sample.path,state:'成功',message:'已移入回收站'}]}
        reports[workspace] = [report, ...(reports[workspace] ?? [])].slice(0,20)
        return report
      }
      case 'reports': return reports[workspace] ?? []
      case 'process_icons': return {icons:{},pending:false}
      case 'process_rows': return pagination(!data.key || String(data.key)===String(key)
        ? [{id:'demo',key,depth:0,name:'redesk-demo',rss:33554432}] : [])
      case 'process_select':
        if (String(data.key)!==String(key)) throw new Error('进程已退出，请重新选择')
        state.memory.selected = {key,name:'redesk-demo',rss:33554432,trace:{active:false,events:[]},
          report:{metrics:{rss:33554432,uss:24000000,cpu_percent:1.8,read_bps:120400,write_bps:45000},
            curves:{rss:[[0,32000000],[1,33554432]],cpu_percent:[[0,1],[1,1.8]],read_bps:[[0,20000],[1,120400]],write_bps:[[0,10000],[1,45000]]},
            threads:[{id:4242,cpu_percent:1.8}],open_files:[{path:sample.path}],mappings:[]}}
        return state.memory.selected
      case 'process_stop': return {exited:true,message:'演示进程已结束'}
      case 'process_trace': {
        if (state.memory.selected) state.memory.selected.trace = {active:Boolean(data.enabled),events:[{path:sample.path,operation:'write'}]}
        return null
      }
      case 'block_trace': {
        const result = {active:Boolean(data.enabled),partial:false,stopping:false,count:1,status:data.enabled?'采集中':'采集完成',devices:{'8:0':1}}
        const features = data.enabled ? null : demoFeatures(1,1)
        if (state.memory.selected) state.memory.selected.block_trace = {...result,features}
        return result
      }
      case 'apps_scan': state.apps.generation++; state.apps.stage = '扫描完成'; return state.apps
      case 'app_rows': return pagination([{id:'demo',name:'演示应用',source:'桌面应用',publisher:'演示维护者',version:'1.0',path:'/usr/share/applications/demo.desktop'}])
      case 'deps_scan': state.dependencies.generation++; return state.dependencies
      case 'deps_rows': return pagination([...packages.values()].filter((item)=>
        item.name.includes(String(data.query??'')) && (!data.orphans||item.orphan) &&
        (data.config_only ? item.config_only : true)))
      case 'deps_details': {
        const item=packages.get(String(data.id))
        if (!item) throw new Error('软件包不存在')
        return item
      }
      case 'deps_preview': {
        const id=(data.ids as string[])[0]
        const item=packages.get(id)
        if (!item) throw new Error('软件包不存在')
        packagePlan={id,purge:Boolean(data.purge),token:'apt-'+ ++serial}
        return {...packagePlan,affected:[item],changes:[(data.purge?'Purg ':'Remv ')+item.name],permission:'浏览器模拟 APT'}
      }
      case 'deps_uninstall': {
        if (!packagePlan||packagePlan.token!==data.token||!data.confirmed) throw new Error('卸载预览无效')
        const item=packages.get(packagePlan.id)!
        if (packagePlan.purge) packages.delete(item.id)
        else {item.config_only=true;item.orphan=false}
        packagePlan=null
        residues={token:'residue-'+ ++serial,complete:true,notes:[],items:[
          {id:'residue-cache',path:'/home/demo/.cache/demo-tools/cache.db',bytes:sample.bytes,
            owner:item.name,evidence:'专属缓存',confidence:'high'},
          {id:'residue-plugin',path:'/home/demo/.local/share/demo-tools/plugins/addon.so',bytes:sample.bytes,
            owner:item.name,evidence:'插件目录',confidence:'medium'},
          {id:'residue-document',path:'/home/demo/Documents/example.txt',bytes:sample.bytes,
            owner:item.name,evidence:'用户文档',confidence:'low'},
        ]}
        state.dependencies.result={residues}
        state.dependencies.generation++
        return {message:'浏览器已模拟卸载',residues}
      }
      case 'deps_residues': return residues
      case 'deps_residue_recycle': {
        if (!residues||residues.token!==data.token||!data.confirmed) throw new Error('残留清单无效')
        const selected=data.ids as string[]
        for (const item of residues.items.filter((item)=>selected.includes(item.id))) {
          state.directories.vault.unshift({id:'vault-item-'+ ++serial,original:item.path,bytes:item.bytes,status:'vaulted',source:'residue'})
        }
        residues={...residues,items:residues.items.filter((item)=>!selected.includes(item.id))}
        state.dependencies.result={residues}
        return {message:'已模拟回收残留',residues}
      }
      case 'portable_register': {
        const path=String(data.path)
        const id='portable:'+path
        const item: Dependency={id,path,name:String(data.name),source:'Portable',config_only:false,orphan:false,keep:packages.get(id)?.keep??false,
          is_dependency:Boolean(data.is_dependency), present:true,dependency_status:data.dependencies===null?'unknown':'known',
          dependencies:((data.dependencies??[]) as string[]).flatMap((id)=>packages.get(id)??[]),reverse_dependencies:[]}
        packages.set(id,item)
        state.dependencies.generation++
        return item
      }
      case 'portable_keep': {
        const item=packages.get(String(data.id))
        if (!item) throw new Error('便携应用未登记')
        item.keep=Boolean(data.keep)
        state.dependencies.generation++
        return item
      }
      case 'portable_preview': {
        const item=packages.get(String(data.id))
        if (!item?.path) throw new Error('便携应用未登记')
        return makeVaultPlan([item.path])
      }
      case 'directory_add': {
        const root: Root={id:'root-'+ ++serial,path:String(data.path),generation:1,bytes:sample.bytes,
          limit_bytes:Number(data.limit_bytes),over_bytes:0,status:'递归 inotify · 浏览器模拟',
          top_writers:[{key,name:'redesk-demo',path_count:1,last_write_at:Date.now()/1000}]}
        state.directories.roots.push(root)
        const ended_at=Date.now()/1000
        const event:GrowthEvent={id:'growth-'+ ++serial,root_id:root.id,path:root.path,
          started_at:ended_at-15,ended_at,duration_seconds:15,growth_bytes:600*1024**2,
          files:[{path:root.path+'/burst.tmp',size_bytes:600*1024**2,growth_bytes:600*1024**2,change:'new',can_recycle:true}],
          suspects:[{key,name:'redesk-demo',write_bytes:600*1024**2,path_count:1,evidence:'trace'}]}
        growthEvents.unshift(event)
        state.directories.growth_latest=event.id
        return root
      }
      case 'directory_remove':
        state.directories.roots=state.directories.roots.filter((root)=>root.id!==data.id)
        return null
      case 'directory_growth': return {events:growthEvents,error:''}
      case 'directory_growth_preview': {
        const event=growthEvents.find((item)=>item.id===data.event_id)
        const file=event?.files.find((item)=>item.path===data.path&&item.can_recycle)
        if (!event || !file || !state.directories.roots.some((root)=>root.id===event.root_id))
          throw new Error('只能从有效记录预览临时文件')
        const preview=makeVaultPlan([file.path])
        preview.files[0].bytes=file.size_bytes
        return preview
      }
      case 'directory_rows': return pagination(state.directories.roots.some((root)=>root.id===data.id)?[sample]:[])
      case 'vault_preview': return makeVaultPlan(data.paths as string[])
      case 'vault_recycle': {
        if (!vaultPlan||vaultPlan.token!==data.token||!data.confirmed) throw new Error('回收预览无效')
        for (const item of vaultPlan.files) state.directories.vault.unshift({
          id:'vault-item-'+ ++serial,original:item.path,bytes:item.bytes,status:'vaulted',source:'mock',
        })
        vaultPlan=null
        return {message:'已模拟移入应用回收站'}
      }
      case 'vault_restore': case 'vault_purge': {
        if (action==='vault_purge' && data.confirmation!=='删除') throw new Error('请输入「删除」以确认')
        if (!data.confirmed) throw new Error('请先确认')
        const ids=action==='vault_restore'?[data.id]:data.ids as string[]
        state.directories.vault.forEach((item)=>{if(ids.includes(item.id))item.status=action==='vault_restore'?'restored':'purged'})
        return null
      }
      case 'settings_save': {
        const reserve = Number(data.long_trace_min_free_mib??boot.long_trace_min_free_mib)
        if (!Number.isInteger(reserve) || reserve<16 || reserve>=2**43) throw new Error('磁盘预留空间必须是有效整数')
        Object.assign(boot,{theme:data.theme??boot.theme,model:data.model??boot.model,
          has_key:boot.has_key || Boolean(data.key),long_trace_min_free_mib:reserve})
        if (data.long_trace_min_free_mib!=null) storage?.setItem(reserveStorage,String(reserve))
        return boot
      }
      case 'settings_clear_key': boot.has_key = false; return boot
      case 'cleanup_directory_check':
        if (!['/home/demo','/home/demo/Downloads'].includes(String(data.path))) throw new Error('建议的目录不存在，请重新选择')
        return data.path
      case 'ai':
        state.ai = {busy:false,request:++serial,target:'浏览器演示',text:'这是基于演示元数据的本地模拟结果。',
          actions:data.mode==='cleanup' ? [{kind:'cleanup',path:'/home/demo/Downloads'}] :
            [{kind:'limit',key,limits:{memory_high:128*1024**2}},{kind:'save_rule',key,limits:{memory_high:128*1024**2}}]}
        return state.ai
      case 'ai_request': return {messages:[{role:'user',content:'演示摘要'}]}
      case 'ai_cancel': state.ai.busy = false; return state.ai
      case 'demo': state.demo = {running:Boolean(data.enabled),path:'/tmp/redesk-demo'}; return state.demo
      case 'pressure_guard_save': {
        const guard = state.control.pressure_guard!
        guard.config = data as PressureGuardConfig
        if (!guard.config.enabled) {guard.active=null;guard.paused=false}
        return guard.config
      }
      case 'pressure_guard_restore':
        state.control.pressure_guard!.active=null
        state.control.pressure_guard!.paused=true
        return null
      case 'process_limit_rules': return rules
      case 'process_limit_rule_save': {
        const draft = data as LimitRuleDraft
        const value = draft.value.trim()
        if (!draft.name.trim() || !value) throw new Error('请填写规则名称和匹配值')
        if (draft.dimension==='exe' && !value.startsWith('/')) throw new Error('请输入可执行文件的绝对路径')
        const {cpu_cores,cpu_weight,memory_high,memory_max,memory_bytes,read_bps,write_bps,device} = draft.limits
        if ([cpu_cores,cpu_weight,memory_high,memory_max,memory_bytes,read_bps,write_bps].every((limit)=>limit==null))
          throw new Error('至少填写一个资源限制')
        if (memory_high!=null && memory_max!=null && memory_high>memory_max) throw new Error('内存软限额不能超过硬限额')
        if ((read_bps!=null || write_bps!=null) && !/^[0-9]+:[0-9]+$/.test(device??''))
          throw new Error('I/O 限制需选择 major:minor 形式的真实块设备')
        if (draft.id && !rules.some((rule)=>rule.id===draft.id)) throw new Error('规则不存在')
        const next = {...draft,name:draft.name.trim(),value,id:draft.id??crypto.randomUUID(),updated_at:Date.now()/1000}
        rules = [...rules.filter((rule)=>rule.id!==next.id),next]
        storage?.setItem(ruleStorage, JSON.stringify(rules))
        return next
      }
      case 'process_limit_rule_delete':
        if (!rules.some((rule)=>rule.id===data.id)) throw new Error('规则不存在')
        rules = rules.filter((rule)=>rule.id!==data.id)
        storage?.setItem(ruleStorage, JSON.stringify(rules))
        return null
      case 'process_limit_apply':
      case 'process_limit_clear':
        manualLimit = action==='process_limit_apply'
        ruleState()
        return state.control
      case 'scan_cancel': case 'duplicates_cancel': return null
      default: throw new Error('浏览器 Mock 尚未提供该操作')
    }
  }
  return async (action, ...args) => structuredClone(dispatch(action, (args[0] ?? {}) as Record<string, unknown>)) as never
}
