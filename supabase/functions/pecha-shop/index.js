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
 const token=Deno.env.get('BOT_TOKEN')
 if(!token)throw Error('Missing bot token')
 const secret=await crypto.subtle.sign('HMAC',await key(bytes('WebAppData')),bytes(token))
 if(!await crypto.subtle.verify('HMAC',await key(secret),Uint8Array.from(hash.match(/../g),h=>parseInt(h,16)),bytes(check)))return
 const age=Date.now()/1000-Number(params.get('auth_date'))
 if(!(age>=-30&&age<86400))return
 return JSON.parse(params.get('user'))
}

const token=Deno.env.get('BOT_TOKEN')
const endpoint=Deno.env.get('SUPABASE_URL')+'/functions/v1/pecha-shop'
async function api(method,body={}){
 const res=await fetch('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(8000)})
 const j=await res.json()
 if(!j.ok)throw Error('Telegram')
 return j.result
}
async function ensureHook(){
 const info=await api('getWebhookInfo')
 const [cfg]=await db`select * from pecha_shop.setup where id=true`
 if(info.url===endpoint&&cfg.ready)return true
 if(info.url&&info.url!==endpoint||info.pending_update_count>0)return false
 await api('setWebhook',{url:endpoint,secret_token:cfg.secret,allowed_updates:['message','pre_checkout_query'],drop_pending_updates:false})
 await db`update pecha_shop.setup set ready=true where id=true`
 return true
}
async function webhook(req,b){
 const [cfg]=await db`select secret from pecha_shop.setup where id=true`
 if(req.headers.get('x-telegram-bot-api-secret-token')!==cfg.secret)return reply({},403)
 const q=b.pre_checkout_query,m=b.message,p=q||m?.successful_payment||m?.refunded_payment
 if(p){
  const uid=(q||m).from.id,id=p.invoice_payload
  const valid=p.currency==='XTR'&&/^[a-f0-9-]{36}$/.test(id)
  if(q){
   const ok=valid&&(await db`select 1 from pecha_shop.orders where uid=${uid} and id=${id} and amount=${p.total_amount} and gift_sku is not null and paid is null and created>now()-interval '30 minutes'`).length===1
   await api('answerPreCheckoutQuery',{pre_checkout_query_id:q.id,ok,...(!ok?{error_message:'Создайте новый счёт в PechaUp'}:{})})
  }else if(valid&&m.successful_payment){
   const [order]=await db`update pecha_shop.orders set charge=${p.telegram_payment_charge_id},paid=now(),delivery='pending' where id=${id} and uid=${uid} and amount=${p.total_amount} and paid is null returning gift_sku`
   if(order){
    let status='review'
    try{
     until=0
     const match=(await catalog()).some(g=>g.id===order.gift_sku&&g.price===p.total_amount)
     let rejected=!match
     if(match){
      const res=await fetch('https://api.telegram.org/bot'+token+'/sendGift',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({user_id:uid,gift_id:order.gift_sku}),signal:AbortSignal.timeout(9000)})
      const result=await res.json()
      if(result.ok&&result.result===true)status='sent'
      rejected=result.ok===false&&res.status>=400&&res.status<500
     }
     if(rejected&&await api('refundStarPayment',{user_id:uid,telegram_payment_charge_id:p.telegram_payment_charge_id}))status='refund'
    }catch{}
    await db`update pecha_shop.orders set delivery=${status} where id=${id}`
   }
  }else if(valid)await db`update pecha_shop.orders set refunded=now() where id=${id} and charge=${p.telegram_payment_charge_id}`
 }else if(/^\/(paysupport|support|start)\b/.test(m?.text||'')){
  await api('sendMessage',{chat_id:m.chat.id,text:'PechaUp • Поддержка по платежам и подаркам: @pfbseller. Укажите номер заказа. Не сообщайте пароли и коды.'})
 }
 return reply({ok:true})
}
let cached,until=0
async function available(){
 if(!cached||Date.now()>until){cached=await api('getAvailableGifts');until=Date.now()+30000}
 return cached
}
async function catalog(){
 const result=await available()
 return result.gifts.filter(g=>g.remaining_count!==0&&g.personal_remaining_count!==0&&!g.is_premium&&g.star_count>0&&g.star_count<=1000).map(g=>({id:g.id,price:g.star_count,thumb:!!g.sticker?.thumbnail,emoji:g.sticker?.emoji||'🎁'}))
}
Deno.serve(async req=>{
 if(req.method==='OPTIONS')return new Response(null,{headers})
 if(req.method!=='POST')return reply({},405)
 try{
 const b=await req.json()
 if(req.headers.has('x-telegram-bot-api-secret-token'))return await webhook(req,b)
 const user=await auth(b.initData)
 if(!user?.id)return reply({error:'Открой PechaUp заново в Telegram'},401)
 const uid=user.id
 if(b.action==='preview'){
 const item=(await available()).gifts.find(g=>g.id===b.gift)
 if(!item?.sticker?.thumbnail)return reply({},404)
 const file=await api('getFile',{file_id:item.sticker.thumbnail.file_id})
 const image=await fetch('https://api.telegram.org/file/bot'+token+'/'+file.file_path)
 if(!image.ok)return reply({},404)
 return new Response(image.body,{headers:{...headers,'Content-Type':'image/webp','X-Content-Type-Options':'nosniff'}})
 }
 if(b.action==='state'){
 const orders=await db`select id,amount,refunded,delivery from pecha_shop.orders where uid=${uid} and paid is not null order by paid desc limit 10`
 return reply({orders,gifts:await catalog().catch(()=>[])})
 }
 if(b.action==='purchase'){
 const gift=(await catalog()).find(g=>g.id===b.gift&&g.price===b.price&&g.price<=1000)
 if(!gift)return reply({error:'Обнови каталог подарков'})
 if(!await ensureHook())return reply({error:'Оплата приостановлена · @pfbseller'})
 const [o]=await db`insert into pecha_shop.orders(uid,amount,gift_sku) values(${uid},${gift.price},${gift.id}) returning id`
 const url=await api('createInvoiceLink',{title:'Подарок Telegram '+gift.emoji,description:'Подарок для вашего аккаунта. Поддержка @pfbseller',payload:o.id,provider_token:'',currency:'XTR',prices:[{label:'Подарок',amount:gift.price}]})
 return reply({url,id:o.id})
 }
 return reply({},400)
 }catch{return reply({error:'Проверь историю заказов или обратись к @pfbseller'},503)}
})