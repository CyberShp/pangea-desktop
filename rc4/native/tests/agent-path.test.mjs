import assert from 'node:assert/strict'
import { test } from 'node:test'
import { windowsAgentPath, windowsAgentProfile } from '../agent-path.mjs'

test('Windows agent discovery uses shell, installed paths and user shims without cwd or the workbench', () => {
  const home = 'E:/PANGEA-Data/instances/workbench'
  const profile = {
    USERPROFILE:'C:\\Users\\测试 人', APPDATA:'C:\\Users\\测试 人\\AppData\\Roaming',
    LOCALAPPDATA:'C:\\Users\\测试 人\\AppData\\Local',
    PATH:'C:\\Tools;"D:\\Node Bin";d:\\node bin;..;.;C:relative;\\\\server\\share;'+home+';'+home+'/work/bin',
  }
  const live = 'F:\\新安装;C:\\TOOLS;E:\\pangea-data\\instances\\WORKBENCH\\work;C:\\Windows'
  assert.deepEqual(windowsAgentPath(home, profile, live).split(';'), [
    'F:\\新安装','C:\\TOOLS','C:\\Windows','D:\\Node Bin',
    profile.APPDATA+'\\npm', profile.USERPROFILE+'\\.opencode\\bin',
    profile.USERPROFILE+'\\.local\\bin', profile.LOCALAPPDATA+'\\Microsoft\\WinGet\\Links'
  ])
  assert.equal(windowsAgentPath(home,{PATH:';.;C:invalid;D:\\cli'},''),'D:\\cli')
})

test('PowerShell-only CLI profile locations survive a rescan without importing inline or unrelated settings', () => {
  const home = 'D:\\PANGEA-Data\\instances\\workbench'
  const profile = {PATH:'D:\\cli', CODEAGENT_HOME:'C:\\defaults'}
  const output = 'PowerShell startup output\n__PANGEA_AGENT_PATHS__'+JSON.stringify({
    PATH:'C:\\new', OPENCODE_CONFIG:'D:\\旧配置\\opencode.json', NGA_HOME:'D:\\NGA',
    CODEAGENT3_HOME:'C:\\模型 目录', XDG_CONFIG_HOME:'D:\\config',
    CODEAGENT_HOME:'..\\relative', NGA_CONFIG_DIR:home+'\\work',
    OPENCODE_CONFIG_CONTENT:'{}', OPENAI_API_KEY:'private', TEMP:'C:\\temp',
    NODE_OPTIONS:'--invalid', GIT_SSH:'C:\\git', SSH_AUTH_SOCK:'C:\\socket',
  })
  assert.deepEqual(windowsAgentProfile(home,profile,output), {
    ...profile, PATH:'C:\\new;D:\\cli', OPENCODE_CONFIG:'D:\\旧配置\\opencode.json',
    NGA_HOME:'D:\\NGA', CODEAGENT3_HOME:'C:\\模型 目录', XDG_CONFIG_HOME:'D:\\config',
  })
  for (const invalid of ['', 'unrelated', '__PANGEA_AGENT_PATHS__{', '__PANGEA_AGENT_PATHS__null']) {
    assert.deepEqual(windowsAgentProfile(home,profile,invalid),profile)
  }
})
