import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ownClaudeWorkbenchProcess } from '../../adapters/executors/claude/claude-workbench-process'
import { childEnvFor } from '../../adapters/executors/mcp-stdio-spec'
import { Preparation } from '../../adapters/git/worktree-preparation'
import { loadDaemonEnv } from '../../daemon/runtime/daemon-env'
import { GOAL_KEY_NAME } from '../../lib/child-environment'
import { readGoalClaudeKey } from './credentials'

let state: string
const fakeKey = 'fixture-' + 'no-model-key'
const body = `${GOAL_KEY_NAME}=${fakeKey}\n`

beforeEach(()=> { state = mkdtempSync(join(tmpdir(),'goal-credential-')) })
afterEach(()=> { vi.unstubAllEnvs(); rmSync(state,{recursive:true,force:true}) })

it.skipIf(process.platform==='win32')('loads the private daemon credential without populating inherited environment', async () => {
  vi.stubEnv(GOAL_KEY_NAME,undefined)
  const path = join(state,'standing-goals.credentials')
  writeFileSync(join(state,'daemon.env'),body)
  await loadDaemonEnv(state)
  expect(process.env[GOAL_KEY_NAME] === undefined).toBe(true)
  expect(readGoalClaudeKey(state)).toBeUndefined()
  writeFileSync(path,body,{mode:0o600})
  expect(readGoalClaudeKey(state) === fakeKey).toBe(true)
  expect(process.env[GOAL_KEY_NAME] === undefined).toBe(true)
  chmodSync(path,0o644)
  expect(readGoalClaudeKey(state)).toBeUndefined()
  chmodSync(path,0o600)
  const linked = join(state,'linked')
  mkdirSync(linked)
  symlinkSync(path,join(linked,'standing-goals.credentials'))
  expect(readGoalClaudeKey(linked)).toBeUndefined()
})

it.skipIf(process.platform==='win32')('strips a synthetic goal key from actual Git, workbench CLI and MCP child environments', async () => {
  writeFileSync(join(state,'standing-goals.credentials'),body,{mode:0o600})
  expect(readGoalClaudeKey(state) === fakeKey).toBe(true)
  vi.stubEnv(GOAL_KEY_NAME,fakeKey)
  vi.stubEnv('UNAPPROVED_HOST_FIXTURE', 'fixture')
  const bin = join(state,'git')
  writeFileSync(bin,`#!/bin/sh\nif [ "${'$'}{${GOAL_KEY_NAME}+present}" ] || [ "${'$'}{UNAPPROVED_HOST_FIXTURE+present}" ]; then exit 89; fi\ncase " $* " in *" --get-regexp "*) exit 1;; esac\nprintf ok\n`,{mode:0o700})
  vi.stubEnv('PATH',state+':'+process.env.PATH)
  expect(await new Preparation().git(state,['rev-parse','HEAD'])).toBe('ok')
  const check = `process.exit(Number(${JSON.stringify(GOAL_KEY_NAME)} in process.env || 'UNAPPROVED_HOST_FIXTURE' in process.env))`
  const explicit = {[GOAL_KEY_NAME]:fakeKey,UNAPPROVED_HOST_FIXTURE:'fixture'}
  const workbench = ownClaudeWorkbenchProcess(undefined)
  const cli = workbench.spawn({command:process.execPath,args:['-e',check],cwd:state,signal:new AbortController().signal,env:explicit})
  expect(await once(cli,'exit')).toEqual([0,null])
  const mcp = {command:process.execPath,args:['-e',check],env:{[GOAL_KEY_NAME]:fakeKey}}
  expect(execFileSync(mcp.command,mcp.args,{cwd:state,env:childEnvFor(mcp,{[GOAL_KEY_NAME]:fakeKey})}).length).toBe(0)
})
