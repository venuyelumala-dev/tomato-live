const { PrismaClient } = require("@prisma/client");
const { JwtService } = require("@nestjs/jwt");
const db = new PrismaClient();
async function issue() {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw Error("Missing signing secret");
  const actor = await db.actor.create({
    data: { role: "ADMIN", lat: 0, lng: 0 },
  });
  console.log(
    new JwtService({ secret }).sign(
      { sub: actor.id, role: actor.role },
      { expiresIn: "1h" },
    ),
  );
}
issue().finally(() => db.$disconnect());
