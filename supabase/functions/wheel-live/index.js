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
const slots=[2,3,5,2,10,3,2,5,3,2,25,2,3,10,2,3,5,2,3,2]
function run(s,now,random,user,b){
 if(s.start&&now>=s.start+5200&&!s.paid){
  const x=slots[s.slot]
  for(const [id,p] of Object.entries(s.bets))if(p.x===x)s.balances[id]+=p.amount*x
  s.history=[x,...s.history].slice(0,6);s.paid=true
 }
 if(!s.start||now>=s.start+9200){
  s.id=(s.id||0)+1;s.start=now+12000;s.slot=Math.floor(random()*slots.length)
  s.paid=false;s.bets={}
 }
 const id=String(user.id),open=now<s.start
 s.balances[id]??=1000
 let error=''
 if(b.action!=='state'){
  if(b.round!==s.id||!open||s.bets[id])error='Приём ставки закрыт'
  else if(b.action==='reset'&&s.balances[id]===0)s.balances[id]=1000
  else if(b.action==='bet'&&slots.includes(b.x)&&Number.isSafeInteger(b.amount)&&b.amount>=1&&b.amount<=Math.min(100000,s.balances[id])){
   s.balances[id]-=b.amount
   s.bets[id]={name:String(user.first_name||'Игрок').slice(0,22),amount:b.amount,x:b.x}
  }else error='Проверь сумму и множитель'
 }
 return {id:s.id,now,start:s.start,slot:open?null:s.slot,paid:s.paid,bank:s.balances[id],error,history:s.history,players:Object.entries(s.bets).map(([k,p])=>({...p,me:k===id}))}
}
let ready
async function init(){
 await db.begin(async sql=>{
  await sql`create schema if not exists pecha_demo`
  await sql`create table if not exists pecha_demo.wheel_v1(id int primary key, state jsonb not null)`
  await sql`insert into pecha_demo.wheel_v1 values (1,'{"history":[],"balances":{}}') on conflict do nothing`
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
   const [row]=await sql`select state from pecha_demo.wheel_v1 where id=1 for update`
   const [{ms}]=await sql`select floor(extract(epoch from clock_timestamp())*1000)::text ms`
   const s=row.state,prev=JSON.stringify(s)
   const result=run(s,Number(ms),()=>crypto.getRandomValues(new Uint32Array(1))[0]/4294967296,user,b)
   if(prev!==JSON.stringify(s))await sql`update pecha_demo.wheel_v1 set state=${sql.json(s)} where id=1`
   return result
  })
  return reply(result)
 }catch{return reply({error:'Сервер временно недоступен'},503)}
})