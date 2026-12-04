export interface TreeNode {
  name: string
  type: 'file' | 'directory' | 'folder'
  children?: TreeNode[]
  truncated?: boolean
  size?: number
}
