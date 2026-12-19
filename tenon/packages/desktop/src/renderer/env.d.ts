import type { ElectronAPI } from "../bridge/types"

declare global {
  interface TenonDesktopAPI extends ElectronAPI {}
  interface Window {
    __TENON__?: {
      deepLinks?: string[]
    }
  }
}
