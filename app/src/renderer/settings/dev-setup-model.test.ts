import { CHECKOUT_TOKEN, DEV_SETUP_CHECKLIST, devSetupPrompt, insertAt, waitingFor } from './dev-setup-model'

describe('the Docker dev setup section', () => {
  it('asks the agent for a draft by the tool, and shows it the setup it has today', () => {
    const fresh = devSetupPrompt('shop', '')
    expect(fresh).toContain('docker_dev_setup_draft')
    expect(fresh).toContain('"shop"')
    expect(fresh).not.toContain('```')
    expect(devSetupPrompt('shop', 'services: {}\n')).toContain('```yaml\nservices: {}\n```')
  })

  it('tells the agent what real projects needed, so nobody has to fix it by hand', () => {
    const prompt = devSetupPrompt('shop', '')
    for (const item of DEV_SETUP_CHECKLIST) expect(prompt).toContain(`- ${item}`)
    // The fixes that were once made by hand: overlays, the own dev script, dev mode, $$, stale build output.
    expect(prompt).toMatch(/opt-in Compose overlays/)
    expect(prompt).toMatch(/own dev script/)
    expect(prompt).toMatch(/NODE_ENV=production/)
    expect(prompt).toContain('$$')
    expect(prompt).toMatch(/earlier production build/)
    expect(prompt).toMatch(/hash of the lockfile/)
    expect(prompt).toContain(CHECKOUT_TOKEN)
  })

  it('gives a draft to the project its conversation asked for, and to no other', () => {
    const waiting = [
      { rootPath: '/repos/shop', name: 'shop', threadId: 't1' },
      { rootPath: '/repos/api', name: 'api', threadId: 't2' },
    ]
    expect(waitingFor(waiting, { threadId: 't1', project: 'Shop', text: 'x' })?.rootPath).toBe('/repos/shop')
    // The only project that conversation asked for, whatever name the agent used.
    expect(waitingFor(waiting, { threadId: 't2', project: 'backend', text: 'x' })?.rootPath).toBe('/repos/api')
    expect(waitingFor(waiting, { threadId: 't9', project: 'shop', text: 'x' })).toBeNull()
    const two = [...waiting, { rootPath: '/repos/web', name: 'web', threadId: 't1' }]
    expect(waitingFor(two, { threadId: 't1', project: 'other', text: 'x' })).toBeNull()
  })

  it('puts the folder token where the cursor is', () => {
    expect(insertAt('- :/app', 2, 2, CHECKOUT_TOKEN)).toEqual({ text: `- ${CHECKOUT_TOKEN}:/app`, cursor: 2 + CHECKOUT_TOKEN.length })
    expect(insertAt('abc', 1, 2, 'X')).toEqual({ text: 'aXc', cursor: 2 })
  })
})
