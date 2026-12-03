import { useDesktop } from "../components/ui"
export function Dashboard() {
  const {boot} = useDesktop()
  return <><h1>ReDesk</h1><p>桌面服务已连接 · {boot.platform}</p></>
}
