import PDFDocument from 'pdfkit';
import Booking from '../models/booking';
import ServiceView from '../models/serviceView';
import { BOOKED_STATUSES, QUOTATION_SENT_EXPR } from './bookingOrigin';
import { computeKpiByRegion, computeKpiSummary } from './kpiMetrics';

interface KpiRange { from: Date; to: Date; }

async function aggregateByService({ from, to }: KpiRange) {
  const [viewRows, bookingRows] = await Promise.all([
    ServiceView.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to } } },
      { $group: { _id: '$serviceId', views: { $sum: 1 } } },
    ]),
    Booking.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to }, 'rfqData.serviceType': { $type: 'string' } } },
      {
        $group: {
          _id: { $toLower: { $trim: { input: '$rfqData.serviceType' } } },
          totalRfqs: { $sum: 1 },
          bookingsCount: { $sum: { $cond: [{ $in: ['$status', BOOKED_STATUSES] }, 1, 0] } },
        },
      },
    ]),
  ]);

  const serviceViews = viewRows
    .map((r: any) => ({ serviceId: String(r._id || ''), views: r.views }))
    .sort((a, b) => b.views - a.views)
    .slice(0, 50);

  const serviceBookings = bookingRows
    .map((r: any) => ({
      serviceType: String(r._id || ''),
      totalRfqs: r.totalRfqs,
      bookingsCount: r.bookingsCount,
    }))
    .sort((a, b) => b.bookingsCount - a.bookingsCount || b.totalRfqs - a.totalRfqs)
    .slice(0, 50);

  return { serviceViews, serviceBookings };
}

async function aggregateResponseTimes({ from, to }: KpiRange) {
  return Booking.aggregate([
    {
      $match: {
        createdAt: { $gte: from, $lte: to },
        professional: { $ne: null },
        $expr: QUOTATION_SENT_EXPR,
        $or: [{ 'quote.submittedAt': { $type: 'date' } }, { 'quoteVersions.0.createdAt': { $type: 'date' } }],
      },
    },
    {
      $project: {
        professional: 1,
        ttfqHours: {
          $divide: [
            { $subtract: [{ $ifNull: [{ $arrayElemAt: ['$quoteVersions.createdAt', 0] }, '$quote.submittedAt'] }, '$createdAt'] },
            1000 * 60 * 60,
          ],
        },
      },
    },
    { $group: { _id: '$professional', avgHours: { $avg: '$ttfqHours' }, quotesSent: { $sum: 1 } } },
    { $sort: { avgHours: 1 } },
    { $limit: 25 },
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'pro' } },
    { $unwind: { path: '$pro', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0,
        name: '$pro.name',
        email: '$pro.email',
        avgHours: { $round: ['$avgHours', 1] },
        quotesSent: 1,
      },
    },
  ]);
}

const drawTable = (doc: PDFKit.PDFDocument, headers: string[], rows: (string | number | null)[][], opts?: { startX?: number }) => {
  const startX = opts?.startX ?? 50;
  const pageWidth = doc.page.width - startX - 50;
  const colWidth = pageWidth / headers.length;

  const renderHeader = () => {
    doc.fontSize(9).font('Helvetica-Bold');
    const y = doc.y;
    headers.forEach((h, i) => {
      doc.text(h, startX + i * colWidth, y, { width: colWidth - 4, lineBreak: false, ellipsis: true });
    });
    doc.moveTo(startX, y + 14).lineTo(startX + pageWidth, y + 14).stroke();
    doc.moveDown(1.2);
    doc.font('Helvetica').fontSize(8);
  };

  renderHeader();
  for (const row of rows) {
    if (doc.y > doc.page.height - 80) {
      doc.addPage();
      renderHeader();
    }
    const rowY = doc.y;
    row.forEach((cell, i) => {
      const text = cell == null ? '' : String(cell);
      doc.text(text, startX + i * colWidth, rowY, { width: colWidth - 4, lineBreak: false, ellipsis: true });
    });
    doc.moveDown(1);
  }
  doc.moveDown(0.5);
};

export async function generateKpiPdf(from: Date, to: Date): Promise<Buffer> {
  const [summary, regionRows, serviceRows, responseRows] = await Promise.all([
    computeKpiSummary({ from, to }),
    computeKpiByRegion({ from, to }),
    aggregateByService({ from, to }),
    aggregateResponseTimes({ from, to }),
  ]);

  return new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const buffers: Buffer[] = [];
      doc.on('data', (b: Buffer) => buffers.push(b));
      doc.on('end', () => resolve(Buffer.concat(buffers)));
      doc.on('error', reject);

      const rangeLabel = `${from.toISOString().slice(0, 10)} to ${to.toISOString().slice(0, 10)}`;

      doc.fontSize(20).font('Helvetica-Bold').text('FIXTRACT — Monthly KPI Report', { align: 'left' });
      doc.fontSize(10).font('Helvetica').text(`Period: ${rangeLabel}`).moveDown(1);

      doc.fontSize(13).font('Helvetica-Bold').text('Summary');
      doc.moveDown(0.5);
      doc.fontSize(10).font('Helvetica');
      const summaryLines: [string, string][] = [
        ['Sign-ups', String(summary.signUps)],
        ['Total bookings', String(summary.totalBookings)],
        ['Completed bookings', String(summary.completedBookings)],
        ['Gross revenue excl. VAT (EUR)', summary.grossRevenue.toFixed(2)],
        ['Platform revenue excl. VAT (EUR)', summary.platformRevenue.toFixed(2)],
        ['Platform VAT (EUR)', summary.platformVat.toFixed(2)],
        ['Quote response rate', `${summary.quotationResponseRate}%`],
        ['Dispute rate', `${summary.disputeRate}%`],
        ['Warranty claim rate', `${summary.warrantyClaimRate}%`],
        ['Refund rate', `${summary.refundRate}%`],
        ['Avg time to first quote', summary.avgTimeToFirstQuoteHours != null ? `${summary.avgTimeToFirstQuoteHours} h` : 'n/a'],
      ];
      for (const [k, v] of summaryLines) {
        doc.text(`${k}: ${v}`);
      }
      doc.moveDown(1);

      doc.fontSize(13).font('Helvetica-Bold').text('By Region (City)');
      doc.moveDown(0.5);
      drawTable(
        doc,
        ['City', 'Sign-ups', 'Views', 'Bookings', 'Gross €', 'Platform €', 'Convert %', 'Dispute %', 'Refund %'],
        regionRows.slice(0, 40).map((r) => [r.city, r.signUps, r.views, r.totalBookings, r.grossRevenue.toFixed(2), r.platformRevenue.toFixed(2), r.quotationConversionRate, r.disputeRate, r.refundRate])
      );

      if (doc.y > doc.page.height - 200) doc.addPage();
      doc.fontSize(13).font('Helvetica-Bold').text('Most-viewed service pages');
      doc.moveDown(0.5);
      drawTable(
        doc,
        ['Service slug', 'Views'],
        serviceRows.serviceViews.slice(0, 40).map((r: any) => [r.serviceId, r.views])
      );

      if (doc.y > doc.page.height - 200) doc.addPage();
      doc.fontSize(13).font('Helvetica-Bold').text('Top booked service types');
      doc.moveDown(0.5);
      drawTable(
        doc,
        ['Service type', 'RFQs', 'Bookings'],
        serviceRows.serviceBookings.slice(0, 40).map((r: any) => [r.serviceType, r.totalRfqs, r.bookingsCount])
      );

      if (doc.y > doc.page.height - 200) doc.addPage();
      doc.fontSize(13).font('Helvetica-Bold').text('Top Professional Response Times (avg hours to first quote)');
      doc.moveDown(0.5);
      drawTable(
        doc,
        ['Professional', 'Email', 'Quotes', 'Avg hours'],
        responseRows.map((r: any) => [r.name || '-', r.email || '-', r.quotesSent, r.avgHours])
      );

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}
