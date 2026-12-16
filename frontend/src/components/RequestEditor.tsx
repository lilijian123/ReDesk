import { useEffect, useRef } from 'react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'

self.MonacoEnvironment = { getWorker: () => new EditorWorker() }

export default function RequestEditor({text}: {text:string}) {
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  useEffect(()=>{
    const instance = monaco.editor.create(host.current!, {
      language:'plaintext',theme:host.current!.closest('[data-theme="dark"]')?'vs-dark':'vs',
      readOnly:true,automaticLayout:true,wordWrap:'on',links:false,lineNumbers:'off',folding:false,
      minimap:{enabled:false},scrollBeyondLastLine:false,ariaLabel:'发送给 AI 的数据（只读）',
    })
    editor.current = instance
    return ()=>{instance.dispose();editor.current=null}
  },[])
  useEffect(()=>{editor.current?.setValue(text)},[text])
  return <div ref={host} style={{height:200}}/>
}
