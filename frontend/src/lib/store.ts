import { create } from 'zustand'

export type Theme = 'dark' | 'light'

export const usePreferences = create<{theme: Theme; setTheme: (theme: Theme) => void}>(
  (set) => ({theme: 'light', setTheme: (theme) => set({theme})}),
)

export type BackgroundTask = {id:string; label:string; path:string; detail:string}
export const useTasks = create<{tasks: BackgroundTask[]; setTasks: (tasks: BackgroundTask[]) => void}>()
  ((set)=>({tasks:[],setTasks:(tasks)=>set({tasks})}))
