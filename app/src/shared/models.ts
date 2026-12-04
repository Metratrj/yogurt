export type ModelBlock = 'in-use' | 'downloading' | 'busy'
export type LocalModel = {
  id: string
  name: string
  purpose: string
  bytes: number
  inUse: boolean
  isWhisper?: boolean
  openvino?: boolean
  fraction?: number
  blocked?: ModelBlock
}
export type ModelInventory = { models: LocalModel[]; bytes: number }
export type RemoveModelResult = 'removed' | 'missing' | 'failed' | ModelBlock
