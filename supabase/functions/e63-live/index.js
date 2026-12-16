import postgres from 'npm:postgres@3.4.5'
const db=postgres(Deno.env.get('SUPABASE_DB_URL'),{prepare:false,max:2,idle_timeout:15})
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'content-type','Cache-Control':'no-store'}
const reply=(body,status=200)=>Response.json(body,{status,headers})
const bytes=s=>new TextEncoder().encode(s)
async function key(k){
 return crypto.subtle.importKey('raw',k,{name:'HMAC',hash:'SHA-256'},false,['sign','verify'])
}
async function auth(data){
 const params=new URLSearchParams(data), hash=params.get('hash')
 if(!hash||!/^[a-f0-9]{64}$/.test(hash))return
 params.delete('hash')
 const check=[...params].map(([k,v])=>k+'='+v).sort().join('\n')
 const token=Deno.env.get('TELEGRAM_BOT_TOKEN')||Deno.env.get('BOT_TOKEN')
 if(!token)throw Error('Missing bot token')
 const secret=await crypto.subtle.sign('HMAC',await key(bytes('WebAppData')),bytes(token))
 if(!await crypto.subtle.verify('HMAC',await key(secret),Uint8Array.from(hash.match(/../g),h=>parseInt(h,16)),bytes(check)))return
 const age=Date.now()/1000-Number(params.get('auth_date'))
 if(!(age>=-30&&age<86400))return
 return JSON.parse(params.get('user'))
}
function run(s,now,random,user,b){
 if(!s.start||now>=s.stop+4000){
  if(s.start)s.history=[s.limit,...s.history].slice(0,5)
  s.id=(s.id||0)+1;s.start=now+8000;s.bets={}
  s.limit=Math.min(3500,Math.floor(115/(1-random())))
  s.stop=s.start+Math.ceil(Math.log(s.limit/100)*1000/.225)
 }
 const phase=now<s.start?'wait':now<s.stop?'run':'end'
 let id=String(user.id),bet=s.bets[id],error=''
 s.balances[id]??=1000
 if(b.action!=='state'){
  if(b.round!==s.id)error='Раунд сменился'
  else if(b.action==='bet'&&phase==='wait'&&!bet&&Number.isSafeInteger(b.amount)&&b.amount>=1&&b.amount<=Math.min(100000,s.balances[id])){
   s.balances[id]-=b.amount
   s.bets[id]={name:String(user.first_name||'Игрок').slice(0,22),amount:b.amount,out:0}
  }else if(b.action==='take'&&phase==='run'&&bet&&!bet.out){
   bet.out=Math.min(s.limit-1,Math.floor(Math.exp((now-s.start)*.000225)*100))
   s.balances[id]+=Math.floor(bet.amount*bet.out/100)
  }else if(b.action==='reset'&&!bet&&s.balances[id]===0)s.balances[id]=1000
  else error='Действие недоступно'
 }
 return {id:s.id,now,start:s.start,phase,limit:phase==='end'?s.limit:null,history:s.history,bank:s.balances[id],error,
 players:Object.entries(s.bets).map(([k,v])=>({...v,me:k===id}))}
}
let ready
async function init(){
 await db.begin(async sql=>{
  await sql`create schema if not exists pecha_demo`
  await sql`create table if not exists pecha_demo.e63(id int primary key, state jsonb not null)`
  await sql`insert into pecha_demo.e63 values (1,'{"history":[],"balances":{}}') on conflict do nothing`
 })
}
Deno.serve(async req=>{
 if(req.method==='OPTIONS')return new Response(null,{headers})
 try{
  const b=await req.json()
  const user=await auth(b.initData)
  if(!user?.id)return reply({error:'Открой игру заново через Telegram'},401)
  await (ready??=init().catch(e=>{ready=null;throw e}))
  const result=await db.begin(async sql=>{
   const [row]=await sql`select state from pecha_demo.e63 where id=1 for update`
   const [{ms}]=await sql`select floor(extract(epoch from clock_timestamp())*1000)::text ms`
   const s=row.state,prev=JSON.stringify(s)
   const result=run(s,Number(ms),()=>crypto.getRandomValues(new Uint32Array(1))[0]/4294967296,user,b)
   if(prev!==JSON.stringify(s))await sql`update pecha_demo.e63 set state=${sql.json(s)} where id=1`
   return result
  })
  return reply(result)
 }catch{return reply({error:'Сервер временно недоступен'},503)}
})