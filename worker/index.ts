// Ergo en Cloudflare (dueño 29-nov-2026: se muda desde Vercel). Un solo Worker: sirve la app (dist/)
// y ejecuta las funciones de api/*.ts SIN cambiar su lógica: este adaptador traduce la petición de
// Cloudflare al estilo Vercel (req, res). Cada función se carga bajo demanda (ya con las variables).
type Mod = { default: (req: any, res: any) => unknown }

const RUTAS: Array<{ patron: RegExp; cargar: () => Promise<Mod>; params?: string[] }> = [
  { patron: /^\/api\/health$/, cargar: () => import('../api/health') },
  { patron: /^\/api\/admin\/init$/, cargar: () => import('../api/admin/init') },
  { patron: /^\/api\/admin\/accesos$/, cargar: () => import('../api/admin/accesos') },
  { patron: /^\/api\/admin\/usuarios$/, cargar: () => import('../api/admin/usuarios') },
  { patron: /^\/api\/ai\/analyze$/, cargar: () => import('../api/ai/analyze') },
  { patron: /^\/api\/evaluaciones$/, cargar: () => import('../api/evaluaciones/index') },
  { patron: /^\/api\/evaluaciones\/([^/]+)$/, cargar: () => import('../api/evaluaciones/[id]'), params: ['id'] },
]

function armarReq(request: Request, url: URL, cuerpo: string, extra: Record<string, string>) {
  const headers: Record<string, string> = {}
  request.headers.forEach((v, k) => { headers[k] = v })
  if (headers['cf-connecting-ip']) headers['x-forwarded-for'] ||= headers['cf-connecting-ip']
  const query: Record<string, string> = { ...extra }
  url.searchParams.forEach((v, k) => { query[k] = v })
  let body: unknown = undefined
  if (cuerpo) {
    if ((headers['content-type'] || '').includes('application/json')) { try { body = JSON.parse(cuerpo) } catch { body = cuerpo } }
    else body = cuerpo
  }
  return { method: request.method, url: url.pathname + url.search, headers, query, body, socket: { remoteAddress: headers['cf-connecting-ip'] || null } }
}

function armarRes() {
  let estado = 200, cuerpo: BodyInit | null = null, listo!: () => void
  const headers = new Headers()
  const terminado = new Promise<void>((r) => { listo = r })
  const res: any = {
    statusCode: 200,
    status(c: number) { estado = c; res.statusCode = c; return res },
    setHeader(k: string, v: string | string[]) { headers.set(k, Array.isArray(v) ? v.join(', ') : String(v)); return res },
    getHeader(k: string) { return headers.get(k) },
    json(o: unknown) { if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=utf-8'); cuerpo = JSON.stringify(o); listo(); return res },
    send(d: any) { if (d !== null && typeof d === 'object' && !(d instanceof Uint8Array)) return res.json(d); cuerpo = d ?? null; listo(); return res },
    end(d?: any) { cuerpo = d ?? null; listo(); return res },
  }
  return { res, terminado, respuesta: () => new Response(cuerpo, { status: estado, headers }) }
}

export default {
  async fetch(request: Request, env: { ASSETS: Fetcher }, ctx: ExecutionContext) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
    const ruta = RUTAS.find((r) => r.patron.test(url.pathname))
    if (!ruta) return Response.json({ error: 'No encontrado' }, { status: 404 })
    const m = url.pathname.match(ruta.patron)!
    const extra: Record<string, string> = {}
    ruta.params?.forEach((p, i) => { extra[p] = decodeURIComponent(m[i + 1]) })
    const mod = await ruta.cargar()
    const cuerpo = ['GET', 'HEAD'].includes(request.method) ? '' : await request.text()
    const req = armarReq(request, url, cuerpo, extra)
    const { res, terminado, respuesta } = armarRes()
    try {
      const trabajo = Promise.resolve(mod.default(req, res))
      ctx.waitUntil(trabajo.catch((e) => console.error(url.pathname, e)))
      await Promise.race([terminado, trabajo])
    } catch (e) {
      console.error(url.pathname, e)
      return Response.json({ error: 'Error interno' }, { status: 500 })
    }
    const r = respuesta()
    r.headers.set('Cache-Control', 'no-store')
    return r
  },
}
