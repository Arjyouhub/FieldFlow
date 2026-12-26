import { Case } from '../models/Case.js';
import { Customer } from '../models/Customer.js';
import { Portfolio } from '../models/Portfolio.js';
import { MonthlyBatch } from '../models/MonthlyBatch.js';
import { User } from '../models/User.js';
import { CustomerLocation } from '../models/CustomerLocation.js';
import { Visit } from '../models/Visit.js';
import { CallLog } from '../models/CallLog.js';
import { AuditLog } from '../models/AuditLog.js';

/**
 * 1. List cases with rich multi-dimensional filters
 */
export async function listCases(req, res) {
  try {
    const {
      portfolioId,
      batchMonth,
      assignedStaff,
      status,
      search,
      page = 1,
      limit = 100,
      isDeleted,
    } = req.query;

    const query = {};

    if (isDeleted === 'true') {
      query.isDeleted = true;
    } else {
      query.isDeleted = { $ne: true };
    }

    // Staff access boundary: Staff can only access their own assigned cases (and non-deleted)
    if (req.user.role === 'staff') {
      query.assignedStaff = req.user._id;
      query.isDeleted = { $ne: true };
    } else if (assignedStaff && assignedStaff !== 'ALL') {
      query.assignedStaff = assignedStaff;
    }

    if (portfolioId && portfolioId !== 'ALL') {
      query.portfolioId = portfolioId;
    }

    if (batchMonth && batchMonth !== 'ALL') {
      query.batchMonth = batchMonth;
    }

    if (status && status !== 'ALL') {
      query.status = status;
    }

    // Search by loanAccountNo, referenceNumber, or customer phone/name
    if (search && search.trim()) {
      const reg = new RegExp(search.trim(), 'i');

      // Find matching customers first
      const matchedCustomers = await Customer.find({
        $or: [{ name: reg }, { phone: reg }, { address: reg }],
      }).select('_id');

      const customerIds = matchedCustomers.map((c) => c._id);

      query.$or = [
        { loanAccountNo: reg },
        { referenceNumber: reg },
        { customerId: { $in: customerIds } },
      ];
    }

    const total = await Case.countDocuments(query);
    const cases = await Case.find(query)
      .populate('customerId')
      .populate('portfolioId', 'name code defaultRadiusMetres')
      .populate('assignedStaff', 'name phone employeeId team assignedArea')
      .populate('deletedBy', 'name phone role')
      .sort(isDeleted === 'true' ? { deletedAt: -1 } : { createdAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit));

    return res.json({
      success: true,
      total,
      page: Number(page),
      cases,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * 2. Get single case by ID with full history and security check
 */
export async function getCaseById(req, res) {
  try {
    const singleCase = await Case.findById(req.params.id)
      .populate('customerId')
      .populate('portfolioId')
      .populate('assignedStaff', 'name phone employeeId team assignedArea')
      .populate('assignmentHistory.staffId', 'name phone employeeId')
      .populate('assignmentHistory.assignedBy', 'name phone role');

    if (!singleCase) {
      return res.status(404).json({ success: false, message: 'Case record not found' });
    }

    // Role boundary: staff can only view their own assigned cases
    if (
      req.user.role === 'staff' &&
      (!singleCase.assignedStaff || singleCase.assignedStaff._id.toString() !== req.user._id.toString())
    ) {
      return res.status(403).json({
        success: false,
        message: 'Access Denied: You are not authorized to view this unassigned case.',
      });
    }

    const custId = singleCase.customerId?._id || singleCase.customerId;

    const locations = custId
      ? await CustomerLocation.find({
          customerId: custId,
          isActive: true,
        }).sort({ isDefault: -1, createdAt: -1 })
      : [];

    const visitsQuery = [];
    if (custId) visitsQuery.push({ customerId: custId });
    visitsQuery.push({ caseId: singleCase._id });

    const visits = await Visit.find({ $or: visitsQuery })
      .populate('staffId', 'name phone employeeId')
      .sort({ createdAt: -1 });

    const calls = custId
      ? await CallLog.find({ customerId: custId })
          .populate('staffId', 'name phone')
          .sort({ createdAt: -1 })
      : [];

    const formattedVisits = visits.map((v) => {
      const vObj = v.toObject();
      return {
        ...vObj,
        staffName: vObj.staffId?.name || vObj.staffName || 'Former Field Staff',
        staffPhone: vObj.staffId?.phone || vObj.staffPhone || '',
        staffEmployeeId: vObj.staffId?.employeeId || vObj.staffEmployeeId || '',
      };
    });

    return res.json({
      success: true,
      case: singleCase,
      customer: singleCase.customerId,
      locations,
      visits: formattedVisits,
      calls,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * 3. Reassign Case(s) to another staff member
 */
export async function reassignCases(req, res) {
  try {
    const { caseIds, targetStaffId, reason } = req.body;

    if (!caseIds || !caseIds.length || !targetStaffId) {
      return res.status(400).json({
        success: false,
        message: 'Case IDs and target staff ID are required.',
      });
    }

    const targetStaff = await User.findById(targetStaffId);
    if (!targetStaff) {
      return res.status(404).json({ success: false, message: 'Target staff member not found.' });
    }

    const updated = [];

    for (const id of caseIds) {
      const c = await Case.findById(id);
      if (!c) continue;

      const previousStaff = c.assignedStaff;
      c.assignedStaff = targetStaff._id;
      c.status = 'assigned';
      c.assignmentHistory.push({
        previousStaff,
        newStaff: targetStaff._id,
        assignedBy: req.user._id,
        timestamp: new Date(),
        reason: reason || 'Administrative reallocation',
      });

      await c.save();

      // Also sync Customer assignedStaff if primary
      await Customer.findByIdAndUpdate(c.customerId, { assignedStaff: targetStaff._id });
      updated.push(c._id);
    }

    await AuditLog.create({
      actorId: req.user._id,
      actorName: req.user.name,
      actorRole: req.user.role,
      action: 'REASSIGN_CASES',
      entityType: 'Case',
      details: { count: updated.length, targetStaff: targetStaff.name, reason },
    }).catch(() => {});

    return res.json({
      success: true,
      message: `Successfully reassigned ${updated.length} case(s) to ${targetStaff.name}.`,
      updatedCount: updated.length,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * 4. Bulk Import Cases with Portfolio and Batch linking
 */
export async function importBulkCases(req, res) {
  try {
    const { portfolioId, batchMonth, defaultStaffId, cases: rawCases } = req.body;

    if (!portfolioId) {
      return res.status(400).json({
        success: false,
        message: 'Portfolio selection is mandatory before importing cases.',
      });
    }

    const portfolio = await Portfolio.findById(portfolioId);
    if (!portfolio) {
      return res.status(404).json({ success: false, message: 'Selected portfolio does not exist.' });
    }

    if (!rawCases || !Array.isArray(rawCases) || rawCases.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No case data rows provided for import.',
      });
    }

    const batchName = (batchMonth || 'OCT-2026').trim().toUpperCase();

    // Ensure MonthlyBatch exists or create it
    let batch = await MonthlyBatch.findOne({ portfolioId, name: batchName });
    if (!batch) {
      batch = await MonthlyBatch.create({
        name: batchName,
        code: `${portfolio.code}-${batchName}`,
        portfolioId,
        month: batchName.split('-')[0] || 'OCT',
        year: Number(batchName.split('-')[1]) || 2026,
        importedBy: req.user._id,
      });
    }

    let successCount = 0;
    let duplicateCount = 0;
    let failedCount = 0;
    const errors = [];
    const normalizedRows = [];

    for (let i = 0; i < rawCases.length; i++) {
      const row = rawCases[i];
      const rowNum = i + 1;

      const accountNo = (
        row.accountNumber ||
        row.loanAccountNo ||
        row.accountId ||
        row.loanNo ||
        row.kbloanid ||
        row.lan ||
        ''
      ).toString().trim() || `ACC-${Date.now().toString().slice(-6)}-${rowNum}`;

      const customerName = (
        row.customerName ||
        row.name ||
        row.cxName ||
        row['cx name'] ||
        row.borrowerName ||
        row.clientName ||
        ''
      ).toString().trim();

      let mobile = (
        row.mobileNumber ||
        row.mobile ||
        row.phone ||
        row[' PHN NO '] ||
        row['PHN NO'] ||
        row.phnNo ||
        row.phn ||
        ''
      ).toString().trim().replace(/[^\d+]/g, '');

      if (mobile.length === 12 && mobile.startsWith('91')) {
        mobile = mobile.slice(2);
      } else if (mobile.length === 11 && mobile.startsWith('0')) {
        mobile = mobile.slice(1);
      }

      const rawPos = row.pos !== undefined ? row.pos : (row.BOM_POS || row.bompos || row.principalOutstanding || 0);
      const pos = Number(String(rawPos).replace(/[^0-9.-]/g, '')) || 0;

      const rawTos = row.tos !== undefined ? row.tos : (row.totalOutstanding || row.outstandingAmount || row.outstanding || 0);
      const tos = Number(String(rawTos).replace(/[^0-9.-]/g, '')) || 0;

      const rawDpd = row.dpd !== undefined ? row.dpd : (row.daysPastDue || row.dpdCount || row.bucket || 0);
      const dpd = Number(String(rawDpd).replace(/[^0-9.-]/g, '')) || 0;

      const outstanding = tos || Number(
        String(row.outstandingAmount || row.outstanding || pos || row.loan_amount || 0).replace(/[^0-9.-]/g, '')
      ) || pos || 0;

      const due = Number(
        String(row.dueAmount || row.emiAmount || row.due || outstanding).replace(/[^0-9.-]/g, '')
      ) || 0;

      const refNo = (row.referenceNumber || row.refNo || row.ref || '').toString().trim();
      const address = (row.address || row.ADDRESS || 'Address on file').toString().trim();
      const city = (row.city || row.permanent_city || 'Kozhikode').toString().trim();
      const area = (row.area || row.permanent_city || row.permanent_pincode || '').toString().trim();
      const targetDefaultStaff = defaultStaffId || req.body.assignedStaff || req.body.assignedStaffId || null;
      const rowStaff = row.assignedStaffId || row.staffId || row.assignedStaff || targetDefaultStaff || null;

      if (!customerName) {
        failedCount++;
        errors.push({ row: rowNum, error: 'Customer Name is required' });
        continue;
      }
      if (!mobile || mobile.length < 10) {
        failedCount++;
        errors.push({ row: rowNum, error: 'Valid 10-digit Mobile Number is required' });
        continue;
      }

      normalizedRows.push({
        rowNum,
        accountNo,
        customerName,
        mobile,
        alternatePhone: (row.alternatePhone || row.altPhone || '').toString().trim(),
        pos,
        tos,
        dpd,
        outstanding,
        due,
        refNo,
        address,
        city,
        area,
        rowStaff,
      });
    }

    if (normalizedRows.length > 0) {
      const allAccountNos = [...new Set(normalizedRows.map((r) => r.accountNo))];
      const allPhones = [...new Set(normalizedRows.map((r) => r.mobile))];

      // Pre-fetch existing cases & customers in 2 parallel queries
      const [existingCases, existingCustomers] = await Promise.all([
        Case.find({ portfolioId, loanAccountNo: { $in: allAccountNos } }).lean(),
        Customer.find({ phone: { $in: allPhones } }).lean(),
      ]);

      const existingCaseMap = new Map(existingCases.map((c) => [c.loanAccountNo, c]));
      const customerByPhoneMap = new Map(existingCustomers.map((c) => [c.phone, c]));

      const caseBulkOps = [];
      const customerBulkOps = [];
      const newCustomersMap = new Map();
      const pendingNewCases = [];

      for (const r of normalizedRows) {
        const existingCase = existingCaseMap.get(r.accountNo);
        if (existingCase) {
          const caseSet = {};
          if (r.rowStaff) {
            caseSet.assignedStaff = r.rowStaff;
            caseSet.status = 'assigned';
          }
          if (r.pos) caseSet.pos = r.pos;
          if (r.tos || r.outstanding) {
            caseSet.tos = r.tos || r.outstanding;
            caseSet.outstandingAmount = r.tos || r.outstanding;
          }
          if (r.due) caseSet.dueAmount = r.due;
          if (r.dpd !== undefined) caseSet.dpd = r.dpd;

          if (Object.keys(caseSet).length > 0) {
            caseBulkOps.push({
              updateOne: {
                filter: { _id: existingCase._id },
                update: { $set: caseSet },
              },
            });
          }

          const custSet = {};
          if (r.rowStaff) custSet.assignedStaff = r.rowStaff;
          if (r.pos) custSet.pos = r.pos;
          if (r.tos || r.outstanding) {
            custSet.tos = r.tos || r.outstanding;
            custSet.outstandingAmount = r.tos || r.outstanding;
          }
          if (r.due) custSet.emiAmount = r.due;
          if (r.dpd !== undefined) custSet.dpd = r.dpd;

          if (Object.keys(custSet).length > 0 && existingCase.customerId) {
            customerBulkOps.push({
              updateOne: {
                filter: { _id: existingCase.customerId },
                update: { $set: custSet },
              },
            });
          }

          duplicateCount++;
          continue;
        }

        // Prevent duplicate accountNo within the same batch payload
        existingCaseMap.set(r.accountNo, { _id: null, accountNo: r.accountNo });

        const existingCust = customerByPhoneMap.get(r.mobile);
        if (existingCust) {
          const custSet = {};
          if (r.rowStaff) custSet.assignedStaff = r.rowStaff;
          if (r.pos) custSet.pos = r.pos;
          if (r.tos || r.outstanding) {
            custSet.tos = r.tos || r.outstanding;
            custSet.outstandingAmount = r.tos || r.outstanding;
          }
          if (r.due) custSet.emiAmount = r.due;
          if (r.dpd !== undefined) custSet.dpd = r.dpd;
          if (Object.keys(custSet).length > 0) {
            customerBulkOps.push({
              updateOne: {
                filter: { _id: existingCust._id },
                update: { $set: custSet },
              },
            });
          }
        } else if (!newCustomersMap.has(r.mobile)) {
          newCustomersMap.set(r.mobile, {
            name: r.customerName,
            phone: r.mobile,
            alternatePhone: r.alternatePhone,
            address: r.address,
            city: r.city,
            area: r.area,
            loanAccountNo: r.accountNo,
            outstandingAmount: r.outstanding,
            emiAmount: r.due,
            pos: r.pos || 0,
            tos: r.tos || r.outstanding,
            dpd: r.dpd || 0,
            portfolioId,
            assignedStaff: r.rowStaff || null,
            batchMonth: batchName,
          });
        }

        pendingNewCases.push(r);
      }

      // 1. Insert new customers in bulk
      if (newCustomersMap.size > 0) {
        const insertedCustomers = await Customer.insertMany(Array.from(newCustomersMap.values()), { ordered: false });
        for (const c of insertedCustomers) {
          customerByPhoneMap.set(c.phone, c);
        }
      }

      // 2. Insert new cases in bulk
      const timeSuffix = Date.now().toString().slice(-6);
      const newCaseDocs = [];
      for (let idx = 0; idx < pendingNewCases.length; idx++) {
        const r = pendingNewCases[idx];
        const cust = customerByPhoneMap.get(r.mobile);
        if (!cust) continue;
        const caseCode = `CAS-${portfolio.code}-${timeSuffix}-${Math.floor(100 + Math.random() * 900)}-${idx}`;
        newCaseDocs.push({
          caseId: caseCode,
          customerId: cust._id,
          portfolioId,
          batchId: batch._id,
          batchMonth: batchName,
          loanAccountNo: r.accountNo,
          referenceNumber: r.refNo,
          outstandingAmount: r.outstanding,
          dueAmount: r.due,
          pos: r.pos || 0,
          tos: r.tos || r.outstanding,
          dpd: r.dpd || 0,
          assignedStaff: r.rowStaff || null,
          status: r.rowStaff ? 'assigned' : 'pending',
        });
      }

      if (newCaseDocs.length > 0) {
        const insertedCases = await Case.insertMany(newCaseDocs, { ordered: false });
        successCount = insertedCases.length;
      }

      // 3. Apply bulk updates for existing cases/customers
      if (caseBulkOps.length > 0) await Case.bulkWrite(caseBulkOps, { ordered: false });
      if (customerBulkOps.length > 0) await Customer.bulkWrite(customerBulkOps, { ordered: false });
    }

    // Update batch totals
    batch.totalCases += successCount;
    await batch.save();

    await AuditLog.create({
      actorId: req.user._id,
      actorName: req.user.name,
      actorRole: req.user.role,
      action: 'BULK_IMPORT_CASES',
      entityType: 'Case',
      details: {
        portfolio: portfolio.name,
        batch: batchName,
        successCount,
        duplicateCount,
        failedCount,
      },
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      createdCases: successCount,
      duplicatesSkipped: duplicateCount,
      failedRows: failedCount,
      message: `Import processed: ${successCount} imported, ${duplicateCount} skipped duplicates, ${failedCount} failed.`,
      stats: {
        successCount,
        duplicateCount,
        failedCount,
        totalProcessed: rawCases.length,
      },
      errors,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * 5. Create a Single Case directly (with manual details and staff assignment)
 */
export async function createSingleCase(req, res) {
  try {
    const {
      portfolioId,
      batchMonth,
      assignedStaff,
      customerName,
      phone,
      alternatePhone,
      loanAccountNo,
      referenceNumber,
      address,
      area,
      city,
      outstandingAmount,
      dueAmount,
    } = req.body;

    if (!customerName || !customerName.trim()) {
      return res.status(400).json({ success: false, message: 'Customer name is required.' });
    }
    if (!phone || !phone.trim()) {
      return res.status(400).json({ success: false, message: 'Phone number is required.' });
    }

    const cleanPhone = phone.trim().replace(/[^\d+]/g, '');

    // Resolve Portfolio: if not provided or 'ALL', use first active portfolio or default
    let targetPortfolioId = portfolioId;
    if (!targetPortfolioId || targetPortfolioId === 'ALL') {
      const defaultPort = (await Portfolio.findOne({ status: 'active' })) || (await Portfolio.findOne());
      if (defaultPort) targetPortfolioId = defaultPort._id;
    }

    const portfolio = targetPortfolioId ? await Portfolio.findById(targetPortfolioId) : null;
    const portCode = portfolio ? portfolio.code : 'GEN';

    const batchName = (batchMonth || 'OCT-2026').trim().toUpperCase();

    // Ensure MonthlyBatch exists
    let batch = null;
    if (portfolio) {
      batch = await MonthlyBatch.findOne({ portfolioId: portfolio._id, name: batchName });
      if (!batch) {
        batch = await MonthlyBatch.create({
          name: batchName,
          code: `${portfolio.code}-${batchName}`,
          portfolioId: portfolio._id,
          month: batchName.split('-')[0] || 'OCT',
          year: Number(batchName.split('-')[1]) || 2026,
          importedBy: req.user._id,
        });
      }
    }

    const accountNo =
      loanAccountNo && loanAccountNo.trim()
        ? loanAccountNo.trim()
        : `ACC-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

    const outstanding = Number(outstandingAmount || 0) || 0;
    const due = Number(dueAmount || outstanding) || 0;

    // Find or create customer
    let customer = await Customer.findOne({ phone: cleanPhone });
    if (!customer) {
      customer = await Customer.create({
        name: customerName.trim(),
        phone: cleanPhone,
        alternatePhone: (alternatePhone || '').trim(),
        address: (address || 'Address on file').trim(),
        city: (city || 'Kozhikode').trim(),
        area: (area || '').trim(),
        loanAccountNo: accountNo,
        outstandingAmount: outstanding,
        emiAmount: due,
        portfolioId: portfolio ? portfolio._id : null,
        assignedStaff: assignedStaff || null,
        batchMonth: batchName,
      });
    } else {
      if (assignedStaff) customer.assignedStaff = assignedStaff;
      if (address) customer.address = address.trim();
      if (area) customer.area = area.trim();
      customer.outstandingAmount = outstanding;
      customer.emiAmount = due;
      await customer.save();
    }

    // Check if case with accountNo already exists
    let caseItem = null;
    if (portfolio) {
      caseItem = await Case.findOne({ portfolioId: portfolio._id, loanAccountNo: accountNo });
    }
    if (caseItem) {
      caseItem.assignedStaff = assignedStaff || caseItem.assignedStaff;
      caseItem.status = assignedStaff ? 'assigned' : caseItem.status;
      caseItem.outstandingAmount = outstanding;
      caseItem.dueAmount = due;
      if (referenceNumber) caseItem.referenceNumber = referenceNumber.trim();
      await caseItem.save();
    } else {
      const caseCode = `CAS-${portCode}-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
      caseItem = await Case.create({
        caseId: caseCode,
        customerId: customer._id,
        portfolioId: portfolio ? portfolio._id : null,
        batchId: batch ? batch._id : null,
        batchMonth: batchName,
        loanAccountNo: accountNo,
        referenceNumber: (referenceNumber || '').trim(),
        outstandingAmount: outstanding,
        dueAmount: due,
        assignedStaff: assignedStaff || null,
        status: assignedStaff ? 'assigned' : 'pending',
      });
    }

    if (batch) {
      batch.totalCases = (batch.totalCases || 0) + 1;
      await batch.save();
    }

    await AuditLog.create({
      actorId: req.user._id,
      actorName: req.user.name,
      actorRole: req.user.role,
      action: 'CREATE_SINGLE_CASE',
      entityType: 'Case',
      entityId: caseItem._id,
      details: { caseId: caseItem.caseId, customerName, phone: cleanPhone, assignedStaff },
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      message: 'Case successfully created and allocated to staff officer.',
      case: caseItem,
      customer,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * 6. Soft delete a single case
 */
export async function deleteCase(req, res) {
  try {
    const { id } = req.params;
    const { reason = 'Deleted by administrator' } = req.body;

    const caseItem = await Case.findById(id);
    if (!caseItem) {
      return res.status(404).json({ success: false, message: 'Case not found' });
    }

    if (caseItem.isDeleted) {
      return res.status(400).json({ success: false, message: 'Case is already in trash' });
    }

    caseItem.isDeleted = true;
    caseItem.deletedAt = new Date();
    caseItem.deletedBy = req.user._id;
    caseItem.deleteReason = reason;
    await caseItem.save();

    await AuditLog.create({
      actorId: req.user._id,
      actorName: req.user.name,
      actorRole: req.user.role,
      action: 'DELETE_CASE',
      entityType: 'Case',
      entityId: caseItem._id,
      details: {
        caseId: caseItem.caseId,
        loanAccountNo: caseItem.loanAccountNo,
        reason,
      },
    }).catch(() => {});

    return res.json({
      success: true,
      message: `Case "${caseItem.loanAccountNo}" moved to Trash.`,
      caseId: id,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * 7. Restore a soft-deleted case
 */
export async function restoreCase(req, res) {
  try {
    const { id } = req.params;

    const caseItem = await Case.findById(id);
    if (!caseItem) {
      return res.status(404).json({ success: false, message: 'Case not found' });
    }

    if (!caseItem.isDeleted) {
      return res.status(400).json({ success: false, message: 'Case is not in trash' });
    }

    caseItem.isDeleted = false;
    caseItem.deletedAt = null;
    caseItem.deletedBy = null;
    caseItem.deleteReason = '';
    await caseItem.save();

    // If parent customer was soft-deleted, restore customer too
    if (caseItem.customerId) {
      await Customer.updateOne(
        { _id: caseItem.customerId, isDeleted: true },
        {
          $set: {
            isDeleted: false,
            deletedAt: null,
            deletedBy: null,
            deleteReason: '',
          },
        }
      );
    }

    await AuditLog.create({
      actorId: req.user._id,
      actorName: req.user.name,
      actorRole: req.user.role,
      action: 'RESTORE_CASE',
      entityType: 'Case',
      entityId: caseItem._id,
      details: {
        caseId: caseItem.caseId,
        loanAccountNo: caseItem.loanAccountNo,
      },
    }).catch(() => {});

    return res.json({
      success: true,
      message: `Case "${caseItem.loanAccountNo}" successfully restored.`,
      case: caseItem,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * 8. Bulk delete cases
 */
export async function bulkDeleteCases(req, res) {
  try {
    const { caseIds, reason = 'Bulk delete by administrator' } = req.body;
    if (!caseIds || !Array.isArray(caseIds) || caseIds.length === 0) {
      return res.status(400).json({ success: false, message: 'caseIds array is required' });
    }

    const result = await Case.updateMany(
      { _id: { $in: caseIds }, isDeleted: { $ne: true } },
      {
        $set: {
          isDeleted: true,
          deletedAt: new Date(),
          deletedBy: req.user._id,
          deleteReason: reason,
        },
      }
    );

    await AuditLog.create({
      actorId: req.user._id,
      actorName: req.user.name,
      actorRole: req.user.role,
      action: 'BULK_DELETE_CASES',
      entityType: 'Case',
      details: {
        count: result.modifiedCount,
        reason,
      },
    }).catch(() => {});

    return res.json({
      success: true,
      message: `${result.modifiedCount} case(s) moved to Trash.`,
      count: result.modifiedCount,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * 9. Bulk restore cases
 */
export async function bulkRestoreCases(req, res) {
  try {
    const { caseIds } = req.body;
    if (!caseIds || !Array.isArray(caseIds) || caseIds.length === 0) {
      return res.status(400).json({ success: false, message: 'caseIds array is required' });
    }

    const result = await Case.updateMany(
      { _id: { $in: caseIds }, isDeleted: true },
      {
        $set: {
          isDeleted: false,
          deletedAt: null,
          deletedBy: null,
          deleteReason: '',
        },
      }
    );

    await AuditLog.create({
      actorId: req.user._id,
      actorName: req.user.name,
      actorRole: req.user.role,
      action: 'BULK_RESTORE_CASES',
      entityType: 'Case',
      details: {
        count: result.modifiedCount,
      },
    }).catch(() => {});

    return res.json({
      success: true,
      message: `${result.modifiedCount} case(s) restored successfully.`,
      count: result.modifiedCount,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

