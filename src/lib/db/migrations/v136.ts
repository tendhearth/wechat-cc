import type {Migration} from './types'

// v136 — 分享出去的一件事:对方能不能打开产出的内容(图片 / 网页 / 文本),按链接记。
// 老链接留在 0:主人当时在确认卡上点头的是「看得到文件名」,不能因为升级就多给。新开的链接写 1。
export const migration: Migration = db=>{
  if(!db.query<{name:string},[]>('PRAGMA table_info(matter_shares)').all().some(c=>c.name==='open_outputs'))db.exec('ALTER TABLE matter_shares ADD COLUMN open_outputs INTEGER NOT NULL DEFAULT 0 CHECK(open_outputs IN (0,1))')
}
