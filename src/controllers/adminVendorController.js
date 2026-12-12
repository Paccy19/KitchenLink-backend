const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const adminVendorService = require('../services/adminVendorService');
const vendorRepository = require('../repositories/vendorRepository');
const privateDocumentsService = require('../services/privateDocumentsService');

const list = asyncHandler(async (req, res) => {
  res.json(await adminVendorService.list(req.query));
});

const getById = asyncHandler(async (req, res) => {
  res.json(await adminVendorService.getById(req.params.vendorId));
});

const setStatus = asyncHandler(async (req, res) => {
  res.json(
    await adminVendorService.setStatus(
      req.params.vendorId,
      { status: req.body?.status, reason: req.body?.reason },
      req.admin,
      req
    )
  );
});

const counts = asyncHandler(async (req, res) => {
  res.json(await adminVendorService.counts());
});

const reviewDocuments = asyncHandler(async (req, res) => {
  res.json(await adminVendorService.reviewDocuments(req.params.vendorId, req.admin, req));
});

const setType = asyncHandler(async (req, res) => {
  res.json(await adminVendorService.setType(req.params.vendorId, req.body || {}, req.admin, req));
});

const setNationwide = asyncHandler(async (req, res) => {
  res.json(await adminVendorService.setNationwide(req.params.vendorId, req.body || {}, req.admin, req));
});

/** GET /admin/vendors/:vendorId/documents/:index: one verification document (a private file). */
const document = asyncHandler(async (req, res) => {
  const vendor = await vendorRepository.findById(req.params.vendorId).catch(() => null);
  if (!vendor) throw ApiError.notFound('Vendor not found.', 'VENDOR_NOT_FOUND');
  return privateDocumentsService.send(res, vendor, req.params.index);
});

module.exports = { list, getById, setStatus, setType, setNationwide, counts, reviewDocuments, document };
