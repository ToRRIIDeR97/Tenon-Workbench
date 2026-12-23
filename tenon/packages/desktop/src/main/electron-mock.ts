export const electronMock = (overrides: Record<string, unknown> = {}) => ({
  default: {},
  app: { getPath: () => "", isPackaged: false, on: () => {}, off: () => {}, once: () => {} },
  crashReporter: {},
  net: {},
  protocol: {},
  shell: {},
  systemPreferences: {},
  utilityProcess: {},
  ...overrides,
})
