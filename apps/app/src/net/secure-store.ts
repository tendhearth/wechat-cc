import * as SecureStore from 'expo-secure-store'
import { ACCOUNT_ENABLED } from '../account/native'
import { makeComputerPairings } from './computer-pairings'
import { makeCredentialStore } from './credentials'

// AFTER_FIRST_UNLOCK:下一份计划的 iOS 通知扩展要在锁屏后台读推送密钥;与扩展共享的 access group 也在那份计划里加。
const options = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK }
export const credentials = makeCredentialStore(SecureStore, options)
export const computerPairings = ACCOUNT_ENABLED ? makeComputerPairings(SecureStore, options) : undefined
