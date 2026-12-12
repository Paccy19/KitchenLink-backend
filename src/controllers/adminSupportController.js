/**
 * Admin support tools: refunds, read-only customer–kitchen chats and the
 * admin audit trail.
 */
const asyncHandler = require('../utils/asyncHandler');
const refundService = require('../services/refundService');
const chatService = require('../services/chatService');
const adminActionLogService = require('../services/adminActionLogService');

/** GET /admin/refunds */
const listRefunds = asyncHandler(async (req, res) => {
  res.json(await refundService.adminList(req.query));
});

/** PATCH /admin/refunds/:refundId */
const updateRefund = asyncHandler(async (req, res) => {
  res.json(await refundService.adminUpdate(req.params.refundId, req.body, req.admin, req));
});

/** GET /admin/chats (read only: support can look at a chat but never write in it) */
const listChats = asyncHandler(async (req, res) => res.json(await chatService.adminList(req.query)));

/** GET /admin/chats/:conversationId */
const getChat = asyncHandler(async (req, res) => res.json(await chatService.adminGet(req.params.conversationId, req.query)));

/** GET /admin/actions: the admin audit trail. */
const listActions = asyncHandler(async (req, res) => {
  res.json(await adminActionLogService.list(req.query));
});

module.exports = { listRefunds, updateRefund, listChats, getChat, listActions };
