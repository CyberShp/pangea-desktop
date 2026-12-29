import assert from 'node:assert/strict'
import { test } from 'node:test'
import { discussionCatalog, discussionTools, limitDiscussionTools } from '../discussion-bindings.js'

const source = {
  kind:'skill-catalog', form:'catalog', entries:[
    {name:'chosen', description:'One <item>'},
    {name:'removed', description:'Do not show this skill'},
  ],
}
const invocation = {source:{kind:'skill-invocation', name:'removed'}}
function history(...sources) {
  return {
    surface:{nodes:sources.map((_, index) => index)}, seq:sources.length,
    eventAt:seq => ({type:'user/message', data:{source:sources[seq]}, seq}),
  }
}

test('a filtered discussion catalog keeps manual invocations, handles history and suppresses duplicates', () => {
  const chosen = new Set(['chosen'])
  const current = {kind:'enter', messages:[invocation,{source}]}
  const result = discussionCatalog(current, history(), chosen)
  assert.equal(result.messages[0],invocation)
  const catalog = result.messages[1]
  assert.deepEqual(catalog.source.entries, [source.entries[0]])
  assert.doesNotMatch(JSON.stringify(catalog.content), /removed|Do not show|<item>/)
  assert.deepEqual(discussionCatalog(current, history(catalog.source), chosen).messages, [invocation])
  const restored = discussionCatalog({kind:'enter', messages:[]}, history(source), chosen)
  assert.equal(restored.messages[0].source.update, true)
  assert.deepEqual(restored.messages[0].source.entries, [source.entries[0]])
  const empty = discussionCatalog(current, history(catalog.source), new Set())
  assert.deepEqual(empty.messages[1].source.entries, [])
  assert.doesNotMatch(JSON.stringify(empty.messages[1].content), /chosen|removed/)
  const rejected = {kind:'reject'}
  assert.equal(discussionCatalog(rejected, history(), chosen), rejected)
})

test('a discussion selection also filters newly published MCP tools at dispatch without affecting other sessions', async () => {
  const hooks = {}
  const ctx = {
    tools:{ getAll:() => ['read','skill','mcp__build__x','mcp__docs__x','mcp__liveverify__x'].map(name=>({name})) },
    on:(key,handler) => { hooks[key] = handler },
  }
  let denied
  const agent = {ctx:{tools:{restrict:({deny}) => {denied = deny; return () => {denied = undefined} }}}}
  const tools = discussionTools(ctx, agent, {skills:['a'],mcp:['b']}, [
    {name:'notes', key:'a', kind:'skill', assistant:true},
    {name:'docs', key:'b', kind:'mcp', assistant:true},
    {name:'build', key:'c', kind:'mcp', assistant:false},
  ])
  assert.deepEqual(denied, ['mcp__build__x'])
  limitDiscussionTools(ctx,new WeakMap([[agent,{tools}]]))
  const attempt = (name, skill, target = agent) => hooks['tools/execute'](
    {name, arguments:{name:skill}, agent:target}, ()=>'ok')
  assert.equal(attempt('skill','notes'),'ok')
  assert.equal(attempt('skill','other').isError,true)
  assert.equal(attempt('mcp__docs__new'),'ok')
  assert.equal(attempt('mcp__new__call').isError,true)
  assert.equal(attempt('mcp__new__call',undefined,{}),'ok')
  tools.dispose()
  assert.equal(denied,undefined)
})
