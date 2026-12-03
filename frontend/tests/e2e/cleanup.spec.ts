import { expect, test } from '@playwright/test'

test('scans, previews, confirms and reports recycle from the browser mock', async ({ page }) => {
  await page.goto('/#/files')
  await expect(page.getByText('浏览器 Mock')).toBeVisible()
  await page.getByRole('button', {name:'添加文件夹'}).click()
  await page.getByRole('button', {name:'开始扫描'}).click()
  await page.getByRole('checkbox', {name:'选择 sample.log'}).check()
  await page.getByRole('button', {name:'预览回收'}).click()
  const dialog = page.getByRole('dialog', {name:'清理预览'})
  await expect(dialog.getByText('/home/demo/Downloads/sample.log')).toBeVisible()
  await expect(dialog.getByText('同分区回收通常不会立即释放空间。')).toBeVisible()
  await dialog.getByRole('button', {name:'确认回收'}).click()
  await expect(page.getByRole('status').getByText('已移入回收站 1 项')).toBeVisible()
  await expect(page.getByRole('checkbox', {name:'选择 sample.log'})).toHaveCount(0)
  await page.getByRole('button', {name:'查看回收报告'}).click()
  await expect(page.getByText('最近 20 次回收报告')).toBeVisible()
  await expect(page.getByText('/home/demo/Downloads/sample.log')).toBeVisible()
})
