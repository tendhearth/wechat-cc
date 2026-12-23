// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { color } from '@wechat-cc/design-tokens'
import type { PlaceT } from '@wechat-cc/protocol'
import { makeDemoBackend } from '../backend/demo'
import { IDS } from '../backend/demo-data'
import { withProviders } from '../state/providers.test-support'
import { usePlaces } from '../state/places'
import { cleanup, mount } from './native-motion.test-support'
import { PlacesStrip } from './PlacesStrip'
vi.mock('react-native',async()=>({...(await import('./native-motion.test-support')).nativeBoundary()}))
vi.mock('expo-localization',()=>({getLocales:()=>[{languageTag:'zh-Hans'}]}))
const flush=()=>act(async()=>{await new Promise(r=>setTimeout(r,0))})
afterEach(async()=>{await cleanup();vi.clearAllMocks()})

function Harness({onOpen,onSelect}:{onOpen:(h:string)=>void;onSelect:(p:PlaceT|null)=>void}){
 const places=usePlaces(),[sel,setSel]=useState<string|null>(null)
 return createElement(PlacesStrip,{places:places.places,stale:places.stale,selected:sel,onSelect:(p:PlaceT|null)=>{setSel(p?.key??null);onSelect(p)},onOpen})
}

it('一个地方一行;在等你的有点;点一行选中再点取消;「›」打开该看的那一件',async()=>{
 const demo=makeDemoBackend(),onOpen=vi.fn(),onSelect=vi.fn()
 const ui=await mount(withProviders(createElement(Harness,{onOpen,onSelect}),{backend:demo}));await flush()
 expect(ui.byId('places-strip')).not.toBeNull()
 expect(ui.container.textContent).toContain('portfolio')
 expect(ui.container.textContent).toContain('trip')
 const styles=()=>[...ui.container.querySelectorAll('[data-style]')].map(e=>JSON.parse(e.getAttribute('data-style')!))
 expect(styles().filter(s=>s.width===8&&s.backgroundColor===color.accent)).toHaveLength(1)
 await act(()=>ui.byId('place-row-1').click())
 expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({name:'trip'}))
 await act(()=>ui.byId('place-row-1').click())
 expect(onSelect).toHaveBeenLastCalledWith(null)
 await act(()=>ui.byId('place-open-0').click())
 expect(onOpen).toHaveBeenCalledWith(`/matter/${IDS.portfolio}`,expect.objectContaining({name:'portfolio'}))
 await act(()=>ui.byId('place-open-1').click())
 expect(onOpen).toHaveBeenLastCalledWith(`/matter/${IDS.trip}`,expect.objectContaining({name:'trip'}))
})

function SeenHarness(){
 const places=usePlaces()
 return createElement(PlacesStrip,{places:places.places,stale:places.stale,selected:null,onSelect:(p:PlaceT|null)=>{if(p)places.seen(p)},onOpen:(_h:string,p:PlaceT)=>places.seen(p)})
}

it('坐回来:点一行 / 从它打开一件 ⇒ 记成看过这个地方;同一时刻不重复记',async()=>{
 const demo=makeDemoBackend(),placeSeen=vi.fn(async()=>{}),first=demo.places!()
 const ui=await mount(withProviders(createElement(SeenHarness),{backend:{...demo,places:()=>first,placeSeen}}));await flush()
 expect(ui.container.textContent).toContain('另有 1 件也动过')
 await act(()=>ui.byId('place-row-1').click());await flush()
 await act(()=>ui.byId('place-open-1').click());await flush()
 expect(placeSeen.mock.calls.map(c=>(c as unknown[])[0])).toHaveLength(1)
 await act(()=>ui.byId('place-row-2').click());await flush()
 expect(placeSeen).toHaveBeenCalledTimes(2)
})

it('连不上:保留上一次的行,不亮「在等你」,说一句',async()=>{
 const demo=makeDemoBackend();let conn=demo.connection();const listeners=new Set<(c:typeof conn)=>void>()
 const backend={...demo,connection:()=>conn,onConnection:(cb:(c:typeof conn)=>void)=>{listeners.add(cb);return()=>{listeners.delete(cb)}}}
 const ui=await mount(withProviders(createElement(Harness,{onOpen:vi.fn(),onSelect:vi.fn()}),{backend}));await flush()
 conn={...conn,state:'offline'};await act(()=>{for(const cb of listeners)cb(conn)});await flush()
 expect(ui.container.textContent).toContain('portfolio')
 expect(ui.container.textContent).toContain('暂时连不上')
 const styles=[...ui.container.querySelectorAll('[data-style]')].map(e=>JSON.parse(e.getAttribute('data-style')!))
 expect(styles.some(s=>s.width===8&&s.backgroundColor===color.accent)).toBe(false)
})

// 话题当骨架 3c:拿不准的归属在那一行下面问一下;改过名的话题行下面灰字「原来叫」。
function AskHarness(){
 const places=usePlaces()
 return createElement(PlacesStrip,{places:places.places,stale:places.stale,selected:null,onSelect:()=>{},onOpen:()=>{},onAnswer:places.answer,answering:places.answering})
}
const question={id:5,text:'这是 1in8b 吗?',choices:[{answer:'yes_rename' as const,label:'是,以后叫 lifelot'},{answer:'yes' as const,label:'是,还叫 1in8b'},{answer:'no' as const,label:'不是'},{answer:'later' as const,label:'先不管'}]}

it('问题画在那一行下面,点一个选项 ⇒ 送回答、刷新;「原来叫」灰字',async()=>{
 const demo=makeDemoBackend(),base=await demo.places!()
 let answered=false
 const placeAnswer=vi.fn(async()=>{answered=true})
 const places=vi.fn(async()=>answered
  ?{...base,places:[{...base.places[2]!,formerly:'1in8b'}]}
  :{...base,places:[{...base.places[2]!,question}]})
 const ui=await mount(withProviders(createElement(AskHarness),{backend:{...demo,places,placeAnswer}}));await flush()
 expect(ui.container.textContent).toContain('这是 1in8b 吗?')
 expect(ui.byId('place-answer-0-yes_rename')?.getAttribute('aria-label')??ui.byId('place-answer-0-yes_rename')?.textContent).toContain('是,以后叫 lifelot')
 await act(()=>ui.byId('place-answer-0-yes_rename').click());await flush()
 expect(placeAnswer).toHaveBeenCalledWith(5,'yes_rename')
 expect(ui.container.textContent).not.toContain('这是 1in8b 吗?')
 expect(ui.container.textContent).toContain('原来叫 1in8b')
})

it('连不上时不画问题(答了也送不到)',async()=>{
 const ui=await mount(withProviders(createElement(PlacesStrip,{places:[{key:'p:0000000000000001',name:'x',line:'',status:'done',waiting:null,moving:false,unseen:false,matterIds:[],messageIds:[],sessionIds:[],updatedAt:1,question} as PlaceT],stale:true,selected:null,onSelect:()=>{},onOpen:()=>{},onAnswer:vi.fn()}),{backend:makeDemoBackend()}));await flush()
 expect(ui.container.textContent).not.toContain('这是 1in8b 吗?')
})

it('回答没送到:不抛出去,按钮重新能点;送的时候按钮点不了、不重复送',async()=>{
 const demo=makeDemoBackend(),base=await demo.places!()
 let release:(()=>void)|undefined
 const placeAnswer=vi.fn(()=>new Promise<void>((_ok,fail)=>{release=()=>fail(new Error('offline'))}))
 const places=vi.fn(async()=>({...base,places:[{...base.places[2]!,question}]}))
 const unhandled=vi.fn();process.on('unhandledRejection',unhandled)
 const ui=await mount(withProviders(createElement(AskHarness),{backend:{...demo,places,placeAnswer}}));await flush()
 await act(()=>ui.byId('place-answer-0-no').click());await flush()
 expect((ui.byId('place-answer-0-later') as HTMLButtonElement).disabled).toBe(true)
 await act(()=>ui.byId('place-answer-0-later').click());await flush()
 expect(placeAnswer).toHaveBeenCalledTimes(1)
 await act(async()=>{release!()});await flush();await flush()
 process.off('unhandledRejection',unhandled)
 expect(unhandled).not.toHaveBeenCalled()
 await act(()=>ui.byId('place-answer-0-later').click());await flush()
 expect(placeAnswer).toHaveBeenCalledTimes(2)
})

it('没有文件夹的话题那一行:点了去话题详情,不当成选中',async()=>{
 const onOpen=vi.fn(),onSelect=vi.fn()
 const row={key:'p:t1',name:'NateGu 公司',line:'年底前报税',status:null,waiting:null,moving:false,unseen:false,updatedAt:Date.now()-3600_000,matterIds:['chat-1'],messageIds:[],sessionIds:[],opensTopic:'T1'} as PlaceT
 const ui=await mount(withProviders(createElement(PlacesStrip,{places:[row],stale:false,selected:null,onSelect,onOpen}),{backend:makeDemoBackend()}));await flush()
 await act(()=>ui.byId('place-row-0').click())
 expect(onOpen).toHaveBeenCalledWith('/topic?id=T1&open=1',row)
 expect(onSelect).not.toHaveBeenCalled()
})
