import { expect, test } from '@playwright/test'

test('capture remains visible after navigating and can be converted', async ({page}) => {
  await page.goto('/#/monitor/io')
  await expect(page.getByRole('heading',{name:'进程 I/O 采集'})).toBeVisible()
  await page.getByRole('button',{name:'浏览',exact:true}).click()
  await page.getByRole('button',{name:'开始采集'}).click()
  const session=page.getByRole('region',{name:'采集监控'})
  await expect(session.getByText('采集中',{exact:true})).toBeVisible()
  await page.getByRole('button',{name:/任务 1/}).click()
  await expect(page.getByRole('link',{name:'块 I/O 采集',exact:true})).toBeVisible()
  await page.getByRole('link',{name:'环境清理'}).click()
  await page.getByRole('link',{name:'进程 I/O 采集',exact:true}).click()
  await expect(session.getByText('采集中',{exact:true})).toBeVisible()
  await expect(session.getByText(/次 · [1-9]/).first()).toBeVisible()
  await page.getByRole('button',{name:'停止采集',exact:true}).click()
  await page.getByRole('button',{name:'转换为 MQSim'}).click()
  await expect(page.getByText(/转换完成 · [1-9]/)).toBeVisible()
})
