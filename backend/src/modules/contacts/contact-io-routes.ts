/**
 * contact-io-routes.ts — Nhập / xuất danh sách khách hàng (Excel/CSV).
 *
 *   GET  /api/v1/contacts/export          — xuất .xlsx theo ĐÚNG bộ lọc của GET /contacts
 *                                            (cùng scope RBAC, không phân trang: xuất hết).
 *   GET  /api/v1/contacts/import/template — file .xlsx mẫu để user điền.
 *   POST /api/v1/contacts/import          — nhận file .xlsx/.csv (multipart), tạo Contact hàng
 *                                            loạt, bỏ qua dòng trùng SĐT, trả báo cáo từng dòng.
 *
 * Dedupe theo chuẩn repo: normalizePhone (loose, dành cho Contact) + partial unique index
 * contacts_org_phone_normalized_alive_unique (org_id, phone_normalized) WHERE merged_into IS NULL.
 *
 * Auth: JWT + org-scoped.
 *   export → requireGrant('contact', 'access')   (như GET /contacts)
 *   import → requireGrant('contact', 'create')
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import ExcelJS from 'exceljs';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { normalizePhone } from '../../shared/utils/phone.js';
import { getContactScope } from './contact-scope.js';
import { AGGREGATE_INCLUDE } from './contact-aggregate-display.js';

const MAX_IMPORT_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_IMPORT_ROWS = 5000;
const MAX_EXPORT_ROWS = 20000; // cap an toàn — org lớn hơn thì lọc bớt trước khi xuất

type QueryParams = Record<string, string>;

/** Tái dựng bộ lọc giống GET /contacts — giữ đúng nghĩa "xuất danh sách đang xem". */
async function buildContactWhere(user: { id: string; orgId: string; role: string }, query: QueryParams) {
  const {
    search = '',
    source = '',
    status = '',
    statusId = '',
    assignedUserId = '',
    threadType = '',
    hasZalo = '',
    multiNick = '',
    scoreMin = '',
    scoreMax = '',
    relationshipKindAny = '',
    dateFrom = '',
    dateTo = '',
    friendInviteMin = '',
  } = query;

  const where: any = { orgId: user.orgId, mergedInto: null };

  const cScope = await getContactScope(user.id, user.orgId, user.role);
  if (!cScope.isOrgAdmin && cScope.accessibleContactIds !== null) {
    where.id = { in: cScope.accessibleContactIds };
  }

  if (source) where.source = source;
  if (status) where.status = status;
  if (statusId) where.statusId = statusId;
  if (assignedUserId) where.assignedUserId = assignedUserId;

  if (hasZalo === 'true' || hasZalo === 'false' || hasZalo === 'unknown') {
    const hasIdentityShape = [
      { friends: { some: { zaloAccount: { archivedAt: null }, relationshipKind: { not: 'ghost' } } } },
      { zaloUid: { not: null } },
      { zaloGlobalId: { not: null } },
      { zaloUsername: { not: null } },
    ];
    where.AND = where.AND ?? [];
    if (hasZalo === 'true') {
      where.AND.push({ OR: [{ hasZalo: true }, ...hasIdentityShape] });
    } else {
      where.AND.push({ NOT: { OR: hasIdentityShape } });
      where.AND.push({ hasZalo: hasZalo === 'false' ? false : null });
    }
  }

  if (scoreMin || scoreMax) {
    where.leadScore = {};
    if (scoreMin) where.leadScore.gte = Number(scoreMin) || 0;
    if (scoreMax) where.leadScore.lte = Number(scoreMax) || 100;
  }

  if (dateFrom || dateTo) {
    where.lastActivity = {};
    if (dateFrom) where.lastActivity.gte = new Date(dateFrom);
    if (dateTo) where.lastActivity.lte = new Date(dateTo + 'T23:59:59.999Z');
  }

  if (threadType === 'group') {
    where.AND = where.AND ?? [];
    where.AND.push({ conversations: { some: { threadType: 'group', orgId: user.orgId } } });
    where.AND.push({ conversations: { none: { threadType: 'user', orgId: user.orgId } } });
    where.AND.push({ OR: [{ phone: null }, { phone: '' }] });
  }

  if (multiNick === 'true') {
    where.AND = where.AND ?? [];
    where.AND.push({ friends: { some: { zaloAccount: { archivedAt: null }, relationshipKind: { not: 'ghost' } } } });
  }

  if (relationshipKindAny) {
    const kinds = relationshipKindAny.split(',').map((s) => s.trim()).filter(Boolean);
    if (kinds.length > 0) where.friends = { some: { relationshipKind: { in: kinds } } };
  }

  if (search) {
    where.OR = [
      { fullName: { contains: search, mode: 'insensitive' } },
      { crmName: { contains: search, mode: 'insensitive' } },
      { phone: { contains: search } },
      { phoneNormalized: { contains: search } },
      { email: { contains: search, mode: 'insensitive' } },
    ];
  }

  if (friendInviteMin) {
    where.friendInviteSentCount = { gte: Number(friendInviteMin) || 0 };
  }

  return where;
}

/** Chuẩn hoá giá trị "nguồn" từ Excel về mã nguồn hợp lệ. */
function normalizeSource(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  const alias: Record<string, string> = {
    'zalo': 'ZALO', 'zalo ads': 'ZALO', 'zaloads': 'ZALO',
    'facebook': 'FACEBOOK', 'facebook ads': 'FACEBOOK', 'fb': 'FACEBOOK', 'fb ads': 'FACEBOOK',
    'website': 'WEBSITE', 'web': 'WEBSITE',
    'giới thiệu': 'REFERRAL', 'gioi thieu': 'REFERRAL', 'referral': 'REFERRAL',
    'gọi điện': 'PHONE_CALL', 'goi dien': 'PHONE_CALL', 'phone call': 'PHONE_CALL',
    'khách đến văn phòng': 'WALK_IN', 'walk in': 'WALK_IN',
    'tiktok': 'TIKTOK', 'youtube': 'YOUTUBE', 'instagram': 'INSTAGRAM',
    'báo chí': 'BAO_CHI', 'bao chi': 'BAO_CHI',
    'website ads': 'WEBSITE', 'google ads': 'WEBSITE',
  };
  return alias[v.toLowerCase()] ?? v.toUpperCase().replace(/\s+/g, '_');
}

/** Header Excel tiếng Việt → key nội bộ. */
const HEADER_ALIASES: Record<string, string> = {
  'họ tên': 'name', 'ho ten': 'name', 'tên': 'name', 'ten': 'name', 'name': 'name',
  'sđt': 'phone', 'sdt': 'phone', 'số điện thoại': 'phone', 'so dien thoai': 'phone', 'phone': 'phone',
  'email': 'email', 'e-mail': 'email', 'mail': 'email',
  'nguồn': 'source', 'nguon': 'source', 'nguồn khách': 'source', 'source': 'source',
  'ghi chú': 'notes', 'ghi chu': 'notes', 'notes': 'notes', 'note': 'notes',
};

function detectHeader(cells: string[]): { key: string; index: number }[] {
  const cols: { key: string; index: number }[] = [];
  cells.forEach((raw, index) => {
    const cell = String(raw ?? '').trim().toLowerCase().replace(/^﻿/, '');
    if (!cell) return;
    const key = HEADER_ALIASES[cell];
    if (key && !cols.some((c) => c.key === key)) cols.push({ key, index });
  });
  return cols;
}

/**
 * Parse CSV: tự nhận delimiter (',' hoặc ';' — Excel VN hay xuất ';'), hỗ trợ field
 * có dấu nháy kép và newline bên trong ngoặc, strip BOM UTF-8.
 */
function parseCsv(text: string): string[][] {
  const clean = text.replace(/^﻿/, '');
  const firstLine = clean.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === delimiter) { row.push(cell.trim()); cell = ''; continue; }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(cell.trim());
      cell = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      continue;
    }
    cell += ch;
  }
  row.push(cell.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

/** Đọc sheet đầu tiên thành mảng ô chuỗi. */
async function readSheetRows(buffer: Buffer, filename: string): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  const lower = filename.toLowerCase();
  if (lower.endsWith('.csv')) {
    return parseCsv(buffer.toString('utf8'));
  }
  if (lower.endsWith('.xls')) {
    throw new Error('Chỉ hỗ trợ .xlsx và .csv — file .xls (Excel 97-2003) hãy lưu lại thành .xlsx');
  }
  await wb.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const out: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const values = Array.isArray(row.values) ? row.values.slice(1) : [];
    out.push(values.map((v) => (v == null ? '' : String(v).trim())));
  });
  return out;
}

export async function contactIoRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  // ── GET /api/v1/contacts/export — xuất danh sách KH (xlsx) ──────────────
  app.get('/api/v1/contacts/export', { preHandler: requireGrant('contact', 'access') }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!;
      const where = await buildContactWhere(user, request.query as QueryParams);

      const contacts = await prisma.contact.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: MAX_EXPORT_ROWS, // cap — tránh export khổng lồ làm nghẽn app
        include: {
          assignedUser: { select: { fullName: true } },
          // statusRef + friends đã nằm trong AGGREGATE_INCLUDE (chuẩn repo)
          ...AGGREGATE_INCLUDE,
        },
      });

      // Privacy: blur preview/PII của nick riêng tư không thuộc viewer (cùng quy tắc GET /contacts)
      const { buildPrivacyContext, shouldRedactContactPii, redactContact } = await import('../privacy/redact.js');
      const privacyCtx = await buildPrivacyContext(request);
      const redacted: typeof contacts = [];
      for (const c of contacts) {
        const shouldRedact = await shouldRedactContactPii(c.id, privacyCtx);
        redacted.push(shouldRedact ? (redactContact(c as any, privacyCtx) as typeof c) : c);
      }

      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Khách hàng');
      sheet.columns = [
        { header: 'Họ tên', key: 'name', width: 24 },
        { header: 'SĐT', key: 'phone', width: 16 },
        { header: 'Email', key: 'email', width: 26 },
        { header: 'Nguồn khách', key: 'source', width: 16 },
        { header: 'Trạng thái', key: 'status', width: 16 },
        { header: 'Phụ trách', key: 'owner', width: 20 },
        { header: 'Điểm', key: 'score', width: 8 },
        { header: 'Số nick Zalo', key: 'nicks', width: 12 },
        { header: 'Ngày tạo', key: 'createdAt', width: 14 },
        { header: 'Ghi chú', key: 'notes', width: 34 },
      ];

      for (const c of redacted) {
        const friends = (c as unknown as { friends?: unknown[] }).friends ?? [];
        sheet.addRow({
          name: c.crmName || c.fullName || '',
          phone: c.phone ?? '',
          email: c.email ?? '',
          source: c.source ?? '',
          status: c.statusRef?.name ?? c.status ?? '',
          owner: c.assignedUser?.fullName ?? '',
          score: c.leadScore ?? 0,
          nicks: friends.length,
          createdAt: c.createdAt ? new Date(c.createdAt).toISOString().slice(0, 10) : '',
          notes: (c.notes ?? '').slice(0, 500),
        });
      }
      sheet.getRow(1).font = { bold: true };

      const buffer = await workbook.xlsx.writeBuffer();
      const filename = `khach-hang-${new Date().toISOString().slice(0, 10)}.xlsx`;
      reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      return reply.send(Buffer.from(buffer as ArrayBuffer));
    } catch (err) {
      logger.error('[contacts] Export error:', err);
      return reply.status(500).send({ error: 'Failed to export contacts' });
    }
  });

  // ── GET /api/v1/contacts/import/template — file mẫu để user điền ─────────
  app.get('/api/v1/contacts/import/template', { preHandler: requireGrant('contact', 'access') }, async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Khách hàng');
      sheet.columns = [
        { header: 'Họ tên', key: 'name', width: 24 },
        { header: 'SĐT', key: 'phone', width: 18 },
        { header: 'Email', key: 'email', width: 26 },
        { header: 'Nguồn khách', key: 'source', width: 18 },
        { header: 'Ghi chú', key: 'notes', width: 34 },
      ];
      sheet.getRow(1).font = { bold: true };
      sheet.addRow({
        name: 'Nguyễn Văn A',
        phone: '0912345678',
        email: 'a@example.com',
        source: 'Zalo',
        notes: 'Khách tìm căn hộ 2PN Q.7',
      });
      sheet.addRow({
        name: 'Trần Thị B',
        phone: '0987654321',
        email: '',
        source: 'Facebook',
        notes: '',
      });

      const buffer = await workbook.xlsx.writeBuffer();
      reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      reply.header('Content-Disposition', 'attachment; filename="mau-import-khach-hang.xlsx"');
      return reply.send(Buffer.from(buffer as ArrayBuffer));
    } catch (err) {
      logger.error('[contacts] Import template error:', err);
      return reply.status(500).send({ error: 'Failed to build template' });
    }
  });

  // ── POST /api/v1/contacts/import — nhập KH từ Excel/CSV ──────────────────
  app.post('/api/v1/contacts/import', { preHandler: requireGrant('contact', 'create') }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!;

      // Nhận file multipart (pattern chuẩn repo: for await (const part of request.parts()))
      let buffer: Buffer | null = null;
      let filename = 'upload.xlsx';
      for await (const part of request.parts()) {
        if (part.type === 'file' && part.fieldname === 'file') {
          filename = String(part.filename || 'upload.xlsx');
          buffer = await part.toBuffer();
          break;
        }
      }
      if (!buffer) return reply.status(400).send({ error: 'Thiếu file (field "file")' });
      if (buffer.length > MAX_IMPORT_BYTES) {
        return reply.status(413).send({ error: 'File quá lớn (tối đa 10MB)' });
      }

      const rows = await readSheetRows(buffer, filename);
      if (rows.length < 2) {
        return reply.status(422).send({ error: 'File không có dữ liệu (cần header + ít nhất 1 dòng)' });
      }
      if (rows.length - 1 > MAX_IMPORT_ROWS) {
        return reply.status(413).send({ error: `Tối đa ${MAX_IMPORT_ROWS} dòng mỗi lần` });
      }

      const header = detectHeader(rows[0]);
      if (!header.some((h) => h.key === 'name')) {
        return reply.status(422).send({
          error: 'Thiếu cột "Họ tên" — tải file mẫu để xem định dạng',
          detectedHeaders: rows[0],
        });
      }

      const bodyRows = rows.slice(1);
      const createdIds: string[] = [];
      const skipped: { row: number; reason: string; name?: string }[] = [];
      const errors: { row: number; message: string }[] = [];

      const colOf = (key: string) => header.find((h) => h.key === key)?.index ?? -1;
      const idxName = colOf('name');
      const idxPhone = colOf('phone');
      const idxEmail = colOf('email');
      const idxSource = colOf('source');
      const idxNotes = colOf('notes');

      // Dedup tầng 1: SĐT đã tồn tại trong org (1 query cho toàn bộ file)
      const rawPhones = bodyRows
        .map((r) => (idxPhone >= 0 ? normalizePhone(r[idxPhone]) : null))
        .filter((p): p is string => !!p);
      const existing = rawPhones.length
        ? await prisma.contact.findMany({
            where: { orgId: user.orgId, phoneNormalized: { in: rawPhones } },
            select: { id: true, phoneNormalized: true, fullName: true, crmName: true },
          })
        : [];
      const existingByPhone = new Map(existing.map((c) => [c.phoneNormalized ?? '', c]));

      // Dedup tầng 2: trùng SĐT trong chính file đang import
      const seenInFile = new Set<string>();

      // Bulk write bọc tenantTransaction (RLS) — chuẩn repo cho ghi hàng loạt.
      await tenantTransaction(async (tx) => {
        for (let i = 0; i < bodyRows.length; i++) {
          const r = bodyRows[i];
          const rowNumber = i + 2; // +1 header, +1 base 1
          const name = idxName >= 0 ? String(r[idxName] ?? '').trim() : '';
          if (!name) {
            skipped.push({ row: rowNumber, reason: 'Thiếu họ tên' });
            continue;
          }

          const rawPhone = idxPhone >= 0 ? String(r[idxPhone] ?? '').trim() : '';
          const phoneNormalized = rawPhone ? normalizePhone(rawPhone) : null;
          if (rawPhone && !phoneNormalized) {
            errors.push({ row: rowNumber, message: `SĐT không hợp lệ: "${rawPhone}"` });
            continue;
          }

          if (phoneNormalized) {
            const dup = existingByPhone.get(phoneNormalized);
            if (dup) {
              skipped.push({
                row: rowNumber,
                reason: `SĐT đã tồn tại (${dup.crmName || dup.fullName || dup.id})`,
                name,
              });
              continue;
            }
            if (seenInFile.has(phoneNormalized)) {
              skipped.push({ row: rowNumber, reason: 'Trùng SĐT trong cùng file', name });
              continue;
            }
            seenInFile.add(phoneNormalized);
          }

          try {
            const contact = await tx.contact.create({
              data: {
                orgId: user.orgId,
                fullName: name,
                phone: rawPhone || null,
                phoneNormalized,
                email: idxEmail >= 0 && r[idxEmail] ? String(r[idxEmail]).trim() : null,
                source: idxSource >= 0 ? normalizeSource(String(r[idxSource] ?? '')) : 'excel_import',
                status: 'new',
                hasZalo: null,
                assignedUserId: user.id,
                tags: [],
                metadata: {},
                notes: idxNotes >= 0 && r[idxNotes] ? String(r[idxNotes]).trim() : null,
              },
              select: { id: true },
            });

            // Gắn người phụ trách (primary) — cùng pattern quick-create
            await tx.contactAccess.upsert({
              where: { contactId_userId: { contactId: contact.id, userId: user.id } },
              update: { role: 'primary' },
              create: {
                orgId: user.orgId,
                contactId: contact.id,
                userId: user.id,
                role: 'primary',
                source: 'excel_import',
              },
            });

            createdIds.push(contact.id);
          } catch (err: any) {
            // P2002 = vi phạm partial unique index phone_normalized (race/case khác) → coi như trùng
            if (err?.code === 'P2002') {
              skipped.push({ row: rowNumber, reason: 'SĐT trùng (bị chặn bởi ràng buộc trùng lặp)', name });
            } else {
              logger.error('[contacts] Import row error:', err);
              errors.push({ row: rowNumber, message: 'Lỗi khi tạo khách hàng' });
            }
          }
        }
      });

      return reply.send({
        total: bodyRows.length,
        created: createdIds.length,
        skipped: skipped.length,
        errors: errors.length,
        details: { skipped: skipped.slice(0, 200), errors: errors.slice(0, 200) },
      });
    } catch (err) {
      logger.error('[contacts] Import error:', err);
      return reply.status(500).send({ error: 'Failed to import contacts' });
    }
  });
}
