import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import { scenario, call, offers, waitFor, acceptPath } from './util/http.mjs';

test('ops explains waiting and assigned orders and rejects non-admins', async t => {
  const db = new PrismaClient();
  t.after(() => db.$disconnect());
  const admin = await db.actor.create({data:{role:'ADMIN',lat:0,lng:0}});
  admin.token = new JwtService({secret:process.env.JWT_SECRET}).sign({sub:admin.id,role:'ADMIN'},{expiresIn:'1h'});
  const { ready, customer, drivers:[rider], ping } = await scenario(-45,1);
  const id = await ready();
  const path = `ops/orders/${id}/dispatch-explain`;
  await call(path,null,customer,{},403);
  await call(path,null,null,{},401);
  const empty = await call(path,null,admin,{},200);
  assert.equal(empty.reason,'NO_ONLINE_RIDERS_IN_RADIUS');
  assert.equal(empty.nearby_online_riders,0);
  await ping(rider);
  const offer = await waitFor(async()=>(await offers(rider))[0]);
  const waiting = await call(path,null,admin,{},200);
  assert.equal(waiting.reason,'AWAITING_RIDER_REPLY');
  assert.equal(waiting.offers[0].offer_id,offer.offer_id);
  assert.ok(waiting.offers[0].seconds_remaining>0);
  await call(acceptPath(rider,offer),{},rider,{},200);
  assert.equal((await call(path,null,admin,{},200)).reason,'RIDER_ASSIGNED');
  assert.equal((await db.order.findUnique({where:{id}})).rider_id,rider.id);
});
