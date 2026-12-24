import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {call,payment,offers,waitFor,acceptPath} from './util/http.mjs';
test('customer SSE and grounded support',async()=>{
 const near={lat:17.38,lng:78.48};const {customers:[customer,other],restaurants:[restaurant],riders:[rider]}=await call('eval/actors',{riders:1,restaurants:1,customers:2,near,rider_capacity:2});
 const order=await call('orders',{restaurant_id:restaurant.id,total:500,delivery:{lat:17.39,lng:78.49}},customer,{'Idempotency-Key':randomUUID()});
 const support=async(token,question,status=201)=>call('support/ask',{order_id:order.id,question},token,{},status);
 assert.equal((await support(customer,'where is my order?')).order_status,'PLACED');await support(other,'where is my order?',403);
 const unauthorized=await fetch('http://127.0.0.1:'+process.env.PORT+'/api/orders/'+order.id+'/track',{headers:{Authorization:'Bearer '+other.token}});assert.equal(unauthorized.status,403);
 const abort=new AbortController();const stream=await fetch('http://127.0.0.1:'+process.env.PORT+'/api/orders/'+order.id+'/track',{headers:{Authorization:'Bearer '+customer.token},signal:abort.signal});assert.equal(stream.status,200);const reader=stream.body.getReader();const seen=[];let carry='';
 async function until(type){const end=Date.now()+7000;while(Date.now()<end){const {value}=await reader.read();carry+=new TextDecoder().decode(value);let split;while((split=carry.indexOf('\n\n'))>=0){const chunk=carry.slice(0,split);carry=carry.slice(split+2);const match=/event: (.+)\ndata: (.+)/.exec(chunk);if(match){const event={type:match[1],...JSON.parse(match[2])};seen.push(event);if(event.type===type)return event}}}throw Error('No '+type)}
 assert.equal((await until('snapshot')).status,'PLACED');await call('riders/'+rider.id+'/location',near,rider,{},200);await payment(order.id);await call('orders/'+order.id+'/status',{status:'ACCEPTED'},restaurant);await call('orders/'+order.id+'/status',{status:'READY'},restaurant);const offer=await waitFor(async()=>(await offers(rider))[0]);await call(acceptPath(rider,offer),{},rider,{},200);await until('status');
 await call('orders/'+order.id+'/status',{status:'PICKED_UP'},rider);await call('riders/'+rider.id+'/location',{lat:17.381,lng:78.481},rider,{},200);let location=await until('location');assert.ok(location.eta_seconds>0);const old=location.eta_seconds;
 await call('riders/'+rider.id+'/location',{lat:17.389,lng:78.489},rider,{},200);location=await until('location');assert.ok(location.eta_seconds<old);
 const answer=await support(customer,'why is it late?');assert.equal(answer.order_status,'PICKED_UP');assert.equal(answer.delay_reason,'UNKNOWN');assert.ok(answer.eta_seconds>0);
 abort.abort();console.log({events:seen.map(x=>x.type),etaBefore:old,etaAfter:location.eta_seconds});
});
