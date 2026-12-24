// 给 src/daemon/__e2e__/journey-desktop.ts 用:@playwright/test 只装在这个包里,从仓库根解析不到,在这里转一道手。
export { chromium } from '@playwright/test'
export type { Browser, Page, Route } from '@playwright/test'
