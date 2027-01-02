import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { bytesToBase64 } from '../state/image-upload'
import { pickImages } from './image-pick'

const picker = vi.hoisted(() => ({ pick: vi.fn() }))
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: picker.pick, UIImagePickerPreferredAssetRepresentationMode: { Compatible: 'compatible' } }))
vi.mock('expo-crypto', () => ({ CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, digest: async (_: string, b: Uint8Array) => new Uint8Array(createHash('sha256').update(b).digest()).buffer, randomUUID: () => crypto.randomUUID(), getRandomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) }))

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]), PNG = new Uint8Array(Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000', 'hex'))
const pick = async (bytes: Uint8Array, mimeType: string | undefined, fileName: string | null) => {
  picker.pick.mockResolvedValueOnce({ canceled: false, assets: [{ base64: bytesToBase64(bytes), mimeType, fileName, uri: 'file:///a' }] })
  return (await pickImages(1))!.images[0]!
}

it('iPhone 选截图:说是 PNG、内容是 JPEG ⇒ 按内容说,电脑收', async () => {
  const shot = await pick(JPEG, 'image/png', 'IMG_0042.PNG')
  expect([shot.mime, shot.name]).toEqual(['image/jpeg', 'IMG_0042.jpg'])
  expect(await pick(PNG, 'image/png', null)).toMatchObject({ mime: 'image/png', name: 'photo.png' })
  expect(await pick(JPEG, undefined, 'a/b.heic')).toMatchObject({ mime: 'image/jpeg', name: 'ab.jpg' })
})
