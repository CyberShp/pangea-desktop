import { contextBridge, ipcRenderer } from 'electron'
import { installHistoryNavigationGuard } from './history-navigation'

installHistoryNavigationGuard(window)
const expected = process.argv.find(arg=>arg.startsWith('--pangea-origin='))?.split('=')[1]
if (process.isMainFrame && window.location.origin === expected && /^http:\/\/127\.0\.0\.1:\d+$/.test(expected)) {
  // rc.4 compiles its product name into DocumentTitle. Keep the native session
  // prefix and localize just the title in this isolated product window.
  if (process.argv.includes('--pangea-product')) {
    const display = process.argv.find(arg=>arg.startsWith('--pangea-motion='))
    const profile = process.argv.find(arg=>arg.startsWith('--pangea-appearance='))?.split('=')[1]
    let motion: unknown = null
    if (profile) {
      try { motion = JSON.parse(decodeURIComponent(profile)) } catch { /* Use the standard palette. */ }
    }
    if (display) contextBridge.exposeInMainWorld('__PANGEA_DISPLAY__', {
      reduced: display === '--pangea-motion=quiet',
      motion,
      saveMotion: (value: unknown) => navigator.userActivation.isActive
        ? ipcRenderer.invoke('pangea:save-motion', value) : Promise.resolve(false),
      favorites: (scope: string) => ipcRenderer.invoke('pangea:read-favorites',scope),
      saveFavorites: (scope: string, ids: string[]) => navigator.userActivation.isActive
        ? ipcRenderer.invoke('pangea:save-favorites',scope,ids) : Promise.resolve(false),
      reduceMotion: (value: boolean) => navigator.userActivation.isActive
        ? ipcRenderer.invoke('pangea:reduce-motion',value) : Promise.resolve(false),
    })
    // Only the installed product receives this instance's managed work directory.
    // The current chat may have been opened in an unrelated external project.
    const work = process.argv.find(arg=>arg.startsWith('--pangea-workbench='))?.split('=')[1]
    if (work) contextBridge.exposeInMainWorld('__PANGEA_WORKBENCH__', {root:decodeURIComponent(work)})
    contextBridge.exposeInMainWorld('__PANGEA_BUILD_LINK__', {
      open: (url: string) => navigator.userActivation.isActive
        ? ipcRenderer.invoke('pangea:open-build-link',url) : Promise.resolve('blocked'),
      openDirectory: (directory: string) => navigator.userActivation.isActive
        ? ipcRenderer.invoke('pangea:open-build-directory',directory) : Promise.resolve('blocked'),
    })
    contextBridge.exposeInMainWorld('dshDesktopDirectoryPicker', {
      precision: () => ipcRenderer.invoke('pangea:select-precision'),
    })
    if (process.platform==='win32') {
      // No release paths, arguments or executable names come from web content.
      const check = (action:string,url?:string) => {
        if (navigator.userActivation.isActive) return ipcRenderer.invoke('pangea:check-installed',action,url)
      }
      contextBridge.exposeInMainWorld('__PANGEA_SETUP__', {
        check:()=>check('check'), choose:()=>check('choose'), restore:()=>check('default'),
        importSetup:()=>check('import'), configure:(url:string)=>check('custom',url),
        legacyImport:()=>navigator.userActivation.isActive && ipcRenderer.invoke('pangea:legacy-import'),
      })
    }
    contextBridge.exposeInMainWorld('__PANGEA_INITIAL_CHAT__', {
      take: () => ipcRenderer.invoke('pangea:initial-chat'),
    })
    window.addEventListener('DOMContentLoaded', () => {
      const showProduct = () => {
        const title = document.title.replace(/(^| — )DeepSeek Harness$/i, '$1PANGEA')
        if (title !== document.title) document.title = title
      }
      showProduct()
      const title = document.head.querySelector('title')
      if (title) new MutationObserver(showProduct).observe(title, {childList:true, subtree:true, characterData:true})
    }, {once:true})
  }
  if (process.argv.includes('--pangea-native-picker')) {
    contextBridge.exposeInMainWorld('__PANGEA_FILE_PICKER__', {
      pick: ({purpose}: {purpose?: string} = {}) => ipcRenderer.invoke('pangea:pick-file', purpose),
    })
    contextBridge.exposeInMainWorld('__DSH_DIRECTORY_PICKER__', {
      pick: ({purpose}: {purpose?: string} = {}) => ipcRenderer.invoke('native:pick-directory', purpose),
    })
  }
}
