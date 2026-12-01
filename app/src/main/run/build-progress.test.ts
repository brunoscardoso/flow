import { buildProgressReader, buildStepOf } from './build-progress'

describe('build progress', () => {
  it('reads the step, the count and the instruction from a BuildKit line', () => {
    expect(buildStepOf('#9 [api builder 4/9] RUN uv sync --frozen   --no-dev')).toEqual({ step: 4, total: 9, line: 'RUN uv sync --frozen --no-dev' })
    expect(buildStepOf('#3 [web 2/5] COPY . .')).toEqual({ step: 2, total: 5, line: 'COPY . .' })
    expect(buildStepOf('#9 12.40 Downloading numpy')).toBeNull()
    expect(buildStepOf('#2 [internal] load build definition from Dockerfile')).toBeNull()
    expect(buildStepOf(`#4 [web 1/2] RUN ${'x'.repeat(300)}`)?.line).toHaveLength(120)
  })

  it('reports each new step once, across chunks cut mid-line', () => {
    const seen: string[] = []
    const read = buildProgressReader((p) => seen.push(`${p.step}/${p.total} ${p.line}`))
    read('#5 [web 1/3] FROM node:22\n#5 DONE 0.1s\n#6 [web 2')
    read('/3] RUN npm ci\n#6 1.2 added 900 packages\n#6 [web 2/3] RUN npm ci\n')
    read('#7 [web 3/3] COPY . .')
    // The last line has no end yet: not reported until it does.
    expect(seen).toEqual(['1/3 FROM node:22', '2/3 RUN npm ci'])
    read('\n')
    expect(seen).toEqual(['1/3 FROM node:22', '2/3 RUN npm ci', '3/3 COPY . .'])
  })
})
