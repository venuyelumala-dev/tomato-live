// Never dispatch from SQL. Reconcile persisted facts after HTTP traffic ends.
import { PrismaClient } from "@prisma/client";
export async function audit(orders, riders) {
  const db = new PrismaClient();
  try {
    const ids = orders.map((o) => o.id);
    const byId = new Map(orders.map((o) => [o.id, o.rider]));
    const actors = riders.map((r) => r.actor.id);
    const rows = await db.order.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        paid_at: true,
        rider_id: true,
        status: true,
        offers: { select: { state: true, rider_id: true } },
      },
    });
    const report = {
      orders: rows.length,
      duplicateAssignments: 0,
      missingOrMismatched: 0,
      expired: 0,
      pending: 0,
      unreleased: await db.actor.count({
        where: { id: { in: actors }, used: { not: 0 } },
      }),
      outstandingJobs: await db.dispatchJob.count({
        where: { order_id: { in: ids } },
      }),
    };
    for (const row of rows) {
      const accepted = row.offers.filter((f) => f.state === "ACCEPTED");
      if (accepted.length > 1) report.duplicateAssignments++;
      if (
        !row.paid_at ||
        row.status !== "DELIVERED" ||
        !row.rider_id ||
        accepted.length !== 1 ||
        row.rider_id !== accepted[0]?.rider_id ||
        row.rider_id !== byId.get(row.id)
      )
        report.missingOrMismatched++;
      report.expired += row.offers.filter((f) => f.state === "EXPIRED").length;
      report.pending += row.offers.filter((f) => f.state === "PENDING").length;
    }
    report.pass =
      rows.length === ids.length &&
      !report.duplicateAssignments &&
      !report.missingOrMismatched &&
      !report.pending &&
      !report.unreleased &&
      !report.outstandingJobs &&
      !report.expired;
    return report;
  } finally {
    await db.$disconnect();
  }
}
