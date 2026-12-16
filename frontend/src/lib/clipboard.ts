// WebKitGTK 并非总是提供 Clipboard API。回退控件必须在当前模态框内才能取得焦点。
export async function copyText(value:string, trigger:HTMLButtonElement|null) {
  try {
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    if (!trigger?.parentElement) return false
    const field = document.createElement('textarea')
    field.value = value
    field.readOnly = true
    field.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
    trigger.parentElement.append(field)
    field.select()
    try { return document.execCommand('copy') }
    catch { return false }
    finally { field.remove(); trigger.focus({preventScroll:true}) }
  }
}
