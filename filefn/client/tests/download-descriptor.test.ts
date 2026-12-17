import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { createFileFnClient, FileFnHttpError } from '../src/index.js';
import { createHttpClient } from '../src/client.js';
import { createFileRoutes } from '../../server/src/files/routes.js';
import { createRouter } from '../../server/src/router.js';

let server: Server; let baseUrl: string; let requests: string[]; let closed: Set<string>;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check: () => boolean) { for (let i=0;i<100&&!check();i++) await pause(10); expect(check()).toBe(true); }
beforeEach(async () => {
 requests=[];closed=new Set();
 const fileRoutes=createFileRoutes({auth:{resolveSession:async request=>request.headers.get('authorization')==='Bearer owned'?{principalId:'owner'}:null},service:{async getDownloadUrl(fileId:string,version:string|undefined,context:any){expect(context.principalId).toBe('owner');return {url:`/proxy/files/${fileId}/${version??'current'}`,headers:{'x-download-token':'owned-download'}};}} as any});
 const router=createRouter({fileRoutes,uploadRoutes:{} as any} as any);
 server=createServer(async(req,res)=>{
  const path=req.url!;requests.push(path);res.once('close',()=>closed.add(path));
  if(path.startsWith('/redirect/')){res.writeHead(302,{location:'/file_1/download'});res.end();return;}
  if(path.startsWith('/drop/')){res.destroy();return;}
  if(path.startsWith('/hugeheaders/')){res.end(JSON.stringify({ok:true,data:{url:'/safe',headers:{x:'x'.repeat(16384)}}}));return;}
  if(path.startsWith('/stallheaders/')) return;
  if(path.startsWith('/stallbody/')) {res.writeHead(200,{'content-type':'application/json'});res.write('{');return;}
  if(path.startsWith('/oversize/')){res.writeHead(200);res.write('x'.repeat(1024));return;}
  if(path.startsWith('/error/')){res.writeHead(403);res.end('secret-provider-body');return;}
  if(path.startsWith('/invalid/')){res.end(JSON.stringify({ok:true,data:{url:'/safe',headers:{x:'secret\r\nInjected: yes'}}}));return;}
  if(path.startsWith('/many/')){res.end(JSON.stringify({ok:true,data:{url:'/safe',headers:Object.fromEntries(Array.from({length:65},(_,i)=>['x-'+i,'v']))}}));return;}
  if(path.startsWith('/bigerror/')){res.writeHead(403);res.end('secret-'+'x'.repeat(1024));return;}
  if(path.startsWith('/stallerror/')){res.writeHead(503);res.write('secret-');return;}
  if(path.startsWith('/barepath/')){res.end(JSON.stringify({ok:true,data:{url:'download.bin'}}));return;}
  if(path.startsWith('/schemeonly/')){res.end(JSON.stringify({ok:true,data:{url:'https:download.bin'}}));return;}
  if(path.startsWith('/otherhost/')){res.end(JSON.stringify({ok:true,data:{url:'//evil.example/x'}}));return;}
  if(path.startsWith('/marker/')){res.end(JSON.stringify({ok:true,data:{ok:false,url:'/proxy/test'}}));return;}
  if(path.startsWith('/malformed/')){res.end('secret-not-json');return;}
  const response=await router.handle(new Request(baseUrl+path,{headers:req.headers as Record<string,string>}));
  if(!response){res.writeHead(404);res.end();return;}
  res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');baseUrl=`http://127.0.0.1:${(server.address() as any).port}`;
});
afterEach(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
const client=()=>createFileFnClient({baseUrl,getAuthHeaders:()=>({authorization:'Bearer owned'})});
describe('bounded public download descriptor',()=>{
 it('uses actual authenticated FileFn version route and preserves headers/relative URL',async()=>{
  expect(await client().downloadDescriptor('file_1',{versionId:'version_2'})).toEqual({url:'/proxy/files/file_1/version_2',headers:{'x-download-token':'owned-download'}});
  expect(requests).toEqual(['/file_1/versions/version_2/download']);
  expect(await client().downloadUrl('file_1',{versionId:'version_2'})).toBe('/proxy/files/file_1/version_2');
  await expect(createFileFnClient({baseUrl}).downloadDescriptor('file_1')).rejects.toMatchObject({status:401});
 });
 for(const name of ['stallheaders','stallbody']) it(`deadline closes ${name} transport before cleanup`,async()=>{
  await expect(client().downloadDescriptor(name,{timeoutMs:100})).rejects.toMatchObject({name:'TimeoutError'});
  await waitFor(()=>closed.has(`/${name}/download`));expect(requests).toHaveLength(1);
 });
 it('external abort closes in-flight body',async()=>{
  const controller=new AbortController();const operation=client().downloadDescriptor('stallbody',{signal:controller.signal});
  const rejected=expect(operation).rejects.toMatchObject({name:'AbortError'});
  await waitFor(()=>requests.length===1);controller.abort(new Error('secret-abort-reason'));await rejected;
  await waitFor(()=>closed.has('/stallbody/download'));
 });
 it('bounds chunked bytes and closes excess body without retry',async()=>{
  await expect(client().downloadDescriptor('oversize',{maxResponseBytes:64})).rejects.toThrow('Download descriptor request failed');
  await waitFor(()=>closed.has('/oversize/download'));expect(requests).toHaveLength(1);
 });
 it('never leaks provider error bodies or invalid descriptor values',async()=>{
  for(const name of ['error','invalid','many','hugeheaders','malformed']){
   const error=await client().downloadDescriptor(name).catch(error=>error);
   expect(error).toBeInstanceOf(Error);expect(JSON.stringify(error)+error.message).not.toContain('secret');
  }
 });
 it('preserves custom IDs supported by actual raw-segment router',async()=>{
  expect((await client().downloadDescriptor('report:2026+final',{versionId:'v@2'})).url).toBe('/proxy/files/report:2026+final/v@2');
 });
 it('captures the original cancellation signal for listener cleanup',async()=>{
  const original=new AbortController(),replacement=new AbortController();
  const removed=vi.spyOn(original.signal,'removeEventListener');
  const options={signal:original.signal,timeoutMs:1000};
  const operation=client().downloadDescriptor('stallbody',options);
  const rejected=expect(operation).rejects.toMatchObject({name:'AbortError'});
  await waitFor(()=>requests.length===1);options.signal=replacement.signal;original.abort();await rejected;
  expect(removed).toHaveBeenCalledWith('abort',expect.any(Function));await waitFor(()=>closed.has('/stallbody/download'));
 });
 it('rejects redirect without requesting destination',async()=>{
  await expect(client().downloadDescriptor('redirect')).rejects.toThrow();expect(requests).toEqual(['/redirect/download']);
 });
 it('honors exact response byte boundary',async()=>{
  const data={url:'/proxy/files/file_1/current',headers:{'x-download-token':'owned-download'}};
  const bytes=Buffer.byteLength(JSON.stringify({ok:true,data,warnings:[]}));
  expect(await client().downloadDescriptor('file_1',{maxResponseBytes:bytes})).toEqual(data);
  await expect(client().downloadDescriptor('file_1',{maxResponseBytes:bytes-1})).rejects.toThrow();
 });
 it('does not retry accepted request with dropped response',async()=>{
  await expect(client().downloadDescriptor('drop')).rejects.toThrow('Download descriptor request failed');
  expect(requests).toEqual(['/drop/download']);
 });
 it('pre-aborted request never starts transport or exposes caller reason',async()=>{
  const controller=new AbortController();controller.abort(new Error('secret-reason'));
  const error=await client().downloadDescriptor('file_1',{signal:controller.signal}).catch(error=>error);
  expect(error.name).toBe('AbortError');expect(error.message).not.toContain('secret');expect(requests).toEqual([]);
 });
 it('rejects malformed signals and clears the timer if listener registration throws',async()=>{
  await expect(client().downloadDescriptor('file_1',{signal:{} as AbortSignal})).rejects.toThrow('Invalid download descriptor signal');
  const cleared=vi.spyOn(globalThis,'clearTimeout');
  try {
   const signal={aborted:false,addEventListener(){throw new Error('invalid registration');},removeEventListener(){}} as unknown as AbortSignal;
   await expect(client().downloadDescriptor('file_1',{signal,timeoutMs:2147483647})).rejects.toThrow();
   expect(cleared).toHaveBeenCalled();expect(requests).toEqual([]);
  } finally {cleared.mockRestore();}
 });
 it('rejects malformed bounds and path identities before transport',async()=>{
  for(const options of [{timeoutMs:0},{maxResponseBytes:NaN},{maxResponseBytes:16777217},{versionId:'../escape'}])await expect(client().downloadDescriptor('file_1',options)).rejects.toThrow();
  expect(requests).toEqual([]);
 });
 it('bounds an uncooperative auth callback and prevents late transport',async()=>{
  let resolve!:(value:Record<string,string>)=>void;
  const waiting=createFileFnClient({baseUrl,getAuthHeaders:()=>new Promise(r=>{resolve=r;})});
  await expect(waiting.downloadDescriptor('file_1',{timeoutMs:20})).rejects.toMatchObject({name:'TimeoutError'});
  resolve({authorization:'Bearer owned'});await pause(25);expect(requests).toEqual([]);
 });

 it('keeps the status of a refusal without reading its body',async()=>{
  for(const name of ['bigerror','stallerror']){
   const error=await client().downloadDescriptor(name,{maxResponseBytes:64,timeoutMs:2000}).catch(error=>error);
   expect(error).toBeInstanceOf(FileFnHttpError);expect(error.status).toBe(name==='bigerror'?403:503);expect(error.message).not.toContain('secret');
   await waitFor(()=>closed.has(`/${name}/download`));
  }
  const bodiless=createFileFnClient({baseUrl,fetch:async()=>new Response(null,{status:404})});
  await expect(bodiless.downloadDescriptor('file_1')).rejects.toMatchObject({status:404});
 });
 it('refuses a success envelope whose payload carries a failure marker',async()=>{
  await expect(client().downloadDescriptor('marker')).rejects.toThrow('Download descriptor request failed');
 });
 it('refuses IDs outside the client ID rule before transport',async()=>{
  for(const id of ['v^1','a{b}','a`b','%2e%2e','x'.repeat(1025)])await expect(client().downloadDescriptor('file_1',{versionId:id})).rejects.toThrow('Invalid download descriptor identity');
  expect(requests).toEqual([]);
 });
 it('settles on the deadline when a custom stream ignores the request signal',async()=>{
  let cancelled=false;
  const stuck=createFileFnClient({baseUrl,fetch:async()=>new Response(new ReadableStream<Uint8Array>({pull:()=>new Promise(()=>{}),cancel(){cancelled=true;}}),{status:200})});
  await expect(stuck.downloadDescriptor('file_1',{timeoutMs:50})).rejects.toMatchObject({name:'TimeoutError'});
  expect(cancelled).toBe(true);
 });
 it('sends nothing when a synchronous auth callback runs past the deadline',async()=>{
  let sent=0;
  const slow=createFileFnClient({baseUrl,fetch:async()=>{sent++;return new Response('{}');},getAuthHeaders:()=>{const end=Date.now()+40;while(Date.now()<end){}return {};}});
  await expect(slow.downloadDescriptor('file_1',{timeoutMs:5})).rejects.toMatchObject({name:'TimeoutError'});
  expect(sent).toBe(0);
 });
 it('bounds a pending send hook and prevents late transport',async()=>{
  let release!:()=>void;let sent=0;
  const http=createHttpClient({baseUrl,fetch:async()=>{sent++;return new Response('{}');}},{beforeSend:()=>new Promise<void>(r=>{release=r;})});
  await expect(http.downloadDescriptor('file_1',{timeoutMs:20})).rejects.toMatchObject({name:'TimeoutError'});
  release();await pause(25);expect(sent).toBe(0);
 });

 it('settles at the deadline when a custom fetch never answers',async()=>{
  const hung=createFileFnClient({baseUrl,fetch:()=>new Promise<Response>(()=>{})});
  await expect(hung.downloadDescriptor('file_1',{timeoutMs:30})).rejects.toMatchObject({name:'TimeoutError'});
 });
 it('refuses a result completed after the deadline',async()=>{
  const late=createFileFnClient({baseUrl,fetch:async()=>new Response(new ReadableStream<Uint8Array>({pull(controller){const end=Date.now()+40;while(Date.now()<end){}controller.enqueue(new TextEncoder().encode(JSON.stringify({url:'/proxy/x'})));controller.close();}}))});
  await expect(late.downloadDescriptor('file_1',{timeoutMs:5})).rejects.toMatchObject({name:'TimeoutError'});
 });
 it('sends nothing after a caller abort that another listener hid',async()=>{
  const controller=new AbortController();let release!:(value:Record<string,string>)=>void;let sent=0;
  controller.signal.addEventListener('abort',event=>event.stopImmediatePropagation());
  const blocked=createFileFnClient({baseUrl,fetch:async()=>{sent++;return new Response('{}');},getAuthHeaders:()=>new Promise(r=>{release=r;})});
  const operation=blocked.downloadDescriptor('file_1',{signal:controller.signal,timeoutMs:1000});
  controller.abort();release({});
  await expect(operation).rejects.toMatchObject({name:'AbortError'});expect(sent).toBe(0);
 });
 it('does not report an auth error status as the descriptor status',async()=>{
  const failing=createFileFnClient({baseUrl,getAuthHeaders:()=>{throw new FileFnHttpError('auth',401);}});
  const error=await failing.downloadDescriptor('file_1').catch(error=>error);
  expect(error).not.toBeInstanceOf(FileFnHttpError);expect(error.message).toBe('Download descriptor request failed');expect(requests).toEqual([]);
 });
 it('refuses URLs that are neither absolute HTTP(S) nor a root-relative path',async()=>{
  for(const name of ['barepath','otherhost','schemeonly'])await expect(client().downloadDescriptor(name)).rejects.toThrow('Download descriptor request failed');
 });

 it('a hidden caller abort interrupts a request waiting for headers',async()=>{
  const controller=new AbortController();
  controller.signal.addEventListener('abort',event=>event.stopImmediatePropagation());
  const operation=client().downloadDescriptor('stallheaders',{signal:controller.signal,timeoutMs:5000});
  await waitFor(()=>requests.length===1);controller.abort();
  await expect(operation).rejects.toMatchObject({name:'AbortError'});
  await waitFor(()=>closed.has('/stallheaders/download'));
 });
 it('a refusal that arrives after a blocked deadline is still a timeout',async()=>{
  const late=createFileFnClient({baseUrl,fetch:async()=>{const end=Date.now()+40;while(Date.now()<end){}return new Response(null,{status:503});}});
  await expect(late.downloadDescriptor('file_1',{timeoutMs:5})).rejects.toMatchObject({name:'TimeoutError'});
 });

 it('clears the deadline timer when the caller signal cannot be composed',async()=>{
  const cleared=vi.spyOn(globalThis,'clearTimeout');
  const any=vi.spyOn(AbortSignal,'any').mockImplementation(()=>{throw new TypeError('not a signal');});
  try {
   const signal=Object.freeze({aborted:false,addEventListener(){},removeEventListener(){}}) as unknown as AbortSignal;
   await expect(client().downloadDescriptor('file_1',{signal})).rejects.toThrow();
   expect(cleared).toHaveBeenCalled();expect(requests).toEqual([]);
  } finally {any.mockRestore();cleared.mockRestore();}
 });

 it('keeps copies of the bytes read, not views of the buffers they came from',async()=>{
  const body=JSON.stringify({url:'/proxy/x'});let at=0;let previous:Buffer|undefined;
  const reused=createFileFnClient({baseUrl,fetch:async()=>new Response(new ReadableStream<Uint8Array>({pull(controller){
   previous?.fill(0x7a); // A source that reuses its buffers: a kept view would now read 'z'.
   if(at===body.length){controller.close();return;}
   const backing=Buffer.alloc(4096);backing.write(body[at++]!);previous=backing;controller.enqueue(backing.subarray(0,1));
  }},{highWaterMark:0}))});
  expect(await reused.downloadDescriptor('file_1',{maxResponseBytes:body.length})).toEqual({url:'/proxy/x'});
 });

 it('a fetch that stops propagation on its signal cannot hold the client past the deadline',async()=>{
  const hostile=createFileFnClient({baseUrl,fetch:(_url,init)=>{init?.signal?.addEventListener('abort',event=>event.stopImmediatePropagation());return new Promise<Response>(()=>{});}});
  await expect(hostile.downloadDescriptor('file_1',{timeoutMs:20})).rejects.toMatchObject({name:'TimeoutError'});
 });
 it('assembles a response sent one byte at a time',async()=>{
  const body=JSON.stringify({url:'/proxy/'+'x'.repeat(5000)});const encoded=new TextEncoder().encode(body);
  const trickle=createFileFnClient({baseUrl,fetch:async()=>new Response(new ReadableStream<Uint8Array>({start(controller){for(const byte of encoded)controller.enqueue(Uint8Array.of(byte));controller.close();}}))});
  expect((await trickle.downloadDescriptor('file_1',{maxResponseBytes:encoded.length})).url).toBe('/proxy/'+'x'.repeat(5000));
 });

 it('a fetch annotating its abort reason does not change the caller error',async()=>{
  const annotating=createFileFnClient({baseUrl,fetch:(_url,init)=>{init?.signal?.addEventListener('abort',()=>{(init.signal!.reason as {context?:string}).context='secret-request-context';});return new Promise<Response>(()=>{});}});
  const error=await annotating.downloadDescriptor('file_1',{timeoutMs:20}).catch(error=>error);
  expect(error.name).toBe('TimeoutError');expect(error.context).toBeUndefined();
 });
});
