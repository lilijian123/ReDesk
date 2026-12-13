import { create } from 'zustand'

export type Theme = 'dark' | 'light'

export const usePreferences = create<{theme: Theme; setTheme: (theme: Theme) => void}>(
  (set) => ({theme: 'light', setTheme: (theme) => set({theme})}),
)

const processTreeKey = 'redesk.processTree'

function readProcessTree() {
  try { return localStorage.getItem(processTreeKey) !== 'false' }
  catch { return true }
}

export const useProcessView = create<{tree:boolean; setTree:(tree:boolean)=>void}>((set)=>({
  tree: readProcessTree(),
  setTree: (tree)=>{
    set({tree})
    // Keep the in-session choice even when WebView storage is unavailable.
    try { localStorage.setItem(processTreeKey,String(tree)) } catch { /* session only */ }
  },
}))

export type BackgroundTask = {id:string; label:string; path:string; detail:string}
export const useTasks = create<{tasks: BackgroundTask[]; setTasks: (tasks: BackgroundTask[]) => void}>()
  ((set)=>({tasks:[],setTasks:(tasks)=>set({tasks})}))
