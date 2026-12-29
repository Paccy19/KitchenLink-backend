const { Router } = require('express');
const asyncHandler = require('../utils/asyncHandler');
const requireIdentityAuth = require('../middleware/requireIdentityAuth');
const rateLimit = require('../middleware/rateLimit');
const upload = require('../middleware/upload');
const neighbourService = require('../services/neighbourService');
const nearby = require('../services/nearbyServicesService');
const rentals = require('../services/carRentalService');

/**
 * My Neighbour: people-to-people messages. Any signed-in customer, kitchen or
 * delivery worker token works; it resolves to the person's one-number identity.
 * No sockets: the inbox and an open chat are polled (`after` returns only new
 * messages).
 */
const router = Router();
const byPerson = (req) => {
  const actor = req.identityActor;
  return actor ? `${actor.type}:${actor.account?._id}` : '';
};
const searchLimit = rateLimit({ windowMs: 60 * 1000, max: 30, code: 'NEIGHBOUR_SEARCH_LIMITED', message: 'Too many searches. Wait a minute and try again.', keyBy: byPerson });
const openLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, code: 'NEIGHBOUR_OPEN_LIMITED', message: 'You started too many new chats. Try again later.', keyBy: byPerson });
const sendLimit = rateLimit({ windowMs: 60 * 1000, max: 30, code: 'CHAT_RATE_LIMITED', message: 'You are sending messages too fast. Wait a moment and try again.', keyBy: byPerson });
const groupLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, code: 'NEIGHBOUR_GROUP_LIMITED', message: 'Too many group changes. Try again later.', keyBy: byPerson });
const postLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20, code: 'NEIGHBOUR_POST_LIMITED', message: 'Too many posts. Try again later.', keyBy: byPerson });
const commentLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 40, code: 'NEIGHBOUR_COMMENT_LIMITED', message: 'Too many comments. Try again later.', keyBy: byPerson });
const serviceLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, code: 'NEIGHBOUR_SERVICE_LIMITED', message: 'Too many changes. Try again later.', keyBy: byPerson });
// Price previews follow every change a customer makes to their choices (pure calculation): their own, wider limit.
const priceLimit = rateLimit({ windowMs: 60 * 1000, max: 120, code: 'NEIGHBOUR_PRICE_LIMITED', message: 'Too many price checks. Wait a moment and try again.', keyBy: byPerson });
const bookLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20, code: 'NEIGHBOUR_BOOKING_LIMITED', message: 'Too many bookings. Try again later.', keyBy: byPerson });
const reportLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, code: 'NEIGHBOUR_REPORT_LIMITED', message: 'Too many reports. Try again later.', keyBy: byPerson });

router.use(requireIdentityAuth);

router.get('/me', asyncHandler(async (req, res) => res.json(await neighbourService.me(req.identityActor))));
router.put('/me', asyncHandler(async (req, res) => res.json(await neighbourService.updateProfile(req.identityActor, req.body || {}))));
router.get('/people', searchLimit, asyncHandler(async (req, res) => res.json(await neighbourService.searchPeople(req.identityActor, req.query))));
router.get('/unread-count', asyncHandler(async (req, res) => res.json(await neighbourService.unreadCount(req.identityActor))));
router.get('/conversations', asyncHandler(async (req, res) => res.json(await neighbourService.inbox(req.identityActor, req.query))));
router.post('/conversations', openLimit, asyncHandler(async (req, res) => res.json(await neighbourService.openDirect(req.identityActor, req.body || {}))));
router.get('/conversations/:id', asyncHandler(async (req, res) => res.json(await neighbourService.getConversation(req.identityActor, req.params.id, req.query))));
router.post(
  '/conversations/:id/messages',
  sendLimit,
  ...upload.chatAttachment.single('file'),
  asyncHandler(async (req, res) => res.status(201).json(await neighbourService.send(req.identityActor, req.params.id, req.body || {}, req.file || null)))
);
router.post('/conversations/:id/read', asyncHandler(async (req, res) => res.json(await neighbourService.markRead(req.identityActor, req.params.id))));
router.post('/conversations/:id/typing', asyncHandler(async (req, res) => res.json(await neighbourService.typing(req.identityActor, req.params.id))));
router.put('/conversations/:id/archive', asyncHandler(async (req, res) => res.json(await neighbourService.archive(req.identityActor, req.params.id, req.body || {}))));
router.get('/conversations/:id/messages/:messageId/attachment', asyncHandler(async (req, res) => {
  const file = await neighbourService.attachment(req.identityActor, req.params.id, req.params.messageId);
  res.setHeader('Content-Type', file.type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  const safeName = String(file.name).replace(/[^\w.\- ]/g, '_');
  res.setHeader('Content-Disposition', `${file.kind === 'image' || file.kind === 'video' ? 'inline' : 'attachment'}; filename="${safeName}"`);
  res.sendFile(file.filePath);
}));
// Groups: the chat itself uses the conversation routes above.
router.post('/groups', groupLimit, asyncHandler(async (req, res) => res.status(201).json(await neighbourService.createGroup(req.identityActor, req.body || {}))));
router.put('/groups/:id', groupLimit, asyncHandler(async (req, res) => res.json(await neighbourService.updateGroup(req.identityActor, req.params.id, req.body || {}))));
router.post('/groups/:id/members', groupLimit, asyncHandler(async (req, res) => res.json(await neighbourService.addGroupMembers(req.identityActor, req.params.id, req.body || {}))));
router.delete('/groups/:id/members/:handle', groupLimit, asyncHandler(async (req, res) => res.json(await neighbourService.removeGroupMember(req.identityActor, req.params.id, req.params.handle))));
router.put('/groups/:id/admins/:handle', groupLimit, asyncHandler(async (req, res) => res.json(await neighbourService.setGroupAdmin(req.identityActor, req.params.id, req.params.handle, req.body || {}))));
router.post('/groups/:id/leave', asyncHandler(async (req, res) => res.json(await neighbourService.leaveGroup(req.identityActor, req.params.id))));
// Posts: "I need ..." with an optional photo or short video.
router.get('/posts', searchLimit, asyncHandler(async (req, res) => res.json(await neighbourService.listPosts(req.identityActor, req.query))));
router.post(
  '/posts',
  postLimit,
  ...upload.postMedia.single('media'),
  asyncHandler(async (req, res) => res.status(201).json(await neighbourService.createPost(req.identityActor, req.body || {}, req.file || null)))
);
router.put('/posts/:id', postLimit, asyncHandler(async (req, res) => res.json(await neighbourService.updatePost(req.identityActor, req.params.id, req.body || {}))));
router.delete('/posts/:id', asyncHandler(async (req, res) => res.json(await neighbourService.deletePost(req.identityActor, req.params.id))));
// Comments: anyone comments; anyone replies to a comment (one level).
router.get('/posts/:id/comments', asyncHandler(async (req, res) => res.json(await neighbourService.listComments(req.identityActor, req.params.id, req.query))));
router.post('/posts/:id/comments', commentLimit, asyncHandler(async (req, res) => res.status(201).json(await neighbourService.addComment(req.identityActor, req.params.id, req.body || {}))));
router.delete('/posts/:id/comments/:commentId', asyncHandler(async (req, res) => res.json(await neighbourService.deleteComment(req.identityActor, req.params.id, req.params.commentId))));
router.get('/posts/:id/media', asyncHandler(async (req, res) => {
  const file = await neighbourService.postMedia(req.identityActor, req.params.id);
  res.setHeader('Content-Type', file.type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', 'inline');
  res.sendFile(file.filePath);
}));
router.get('/blocks', asyncHandler(async (req, res) => res.json(await neighbourService.listBlocked(req.identityActor))));
router.post('/blocks', asyncHandler(async (req, res) => res.json(await neighbourService.block(req.identityActor, req.body || {}))));
router.delete('/blocks/:handle', asyncHandler(async (req, res) => res.json(await neighbourService.unblock(req.identityActor, req.params.handle))));
router.post('/reports', reportLimit, asyncHandler(async (req, res) => res.status(201).json(await neighbourService.report(req.identityActor, req.body || {}))));

// Nearby services: providers list services, customers book a slot and pay in the app.
const j = (fn, status = 200) => asyncHandler(async (req, res) => res.status(status).json(await fn(req)));
router.get('/services/categories', j((req) => nearby.categories(req.identityActor)));
router.get('/services/mine', j((req) => nearby.mine(req.identityActor)));
router.get('/services/earnings', j((req) => nearby.earnings(req.identityActor)));
router.post('/services/payouts', serviceLimit, j((req) => nearby.requestPayout(req.identityActor, req.body || {}), 201));
// Service menus (NEARBY_SERVICES_MENU.md): templates, the provider's menu, a provider's public menu.
router.get('/services/templates', j((req) => nearby.templates(req.identityActor, req.query)));
router.post('/services/from-template', serviceLimit, j((req) => nearby.addTemplate(req.identityActor, req.body || {}), 201));
router.get('/services/menu', j((req) => nearby.myMenu(req.identityActor)));
router.put('/services/menu', serviceLimit, j((req) => nearby.updateMenu(req.identityActor, req.body || {})));
router.get('/services/providers/:handle', searchLimit, j((req) => nearby.providerMenu(req.identityActor, req.params.handle)));
router.get('/services', searchLimit, j((req) => nearby.list(req.identityActor, req.query)));
router.post('/services', serviceLimit, j((req) => nearby.create(req.identityActor, req.body || {}), 201));
router.get('/services/:id', j((req) => nearby.get(req.identityActor, req.params.id)));
router.put('/services/:id', serviceLimit, j((req) => nearby.update(req.identityActor, req.params.id, req.body || {})));
router.delete('/services/:id', serviceLimit, j((req) => nearby.remove(req.identityActor, req.params.id)));
router.put('/services/:id/image', serviceLimit, ...upload.single('image'), j((req) => nearby.setImage(req.identityActor, req.params.id, req.body || {}, req.file)));
router.post('/services/:id/price', priceLimit, j((req) => nearby.price(req.identityActor, req.params.id, req.body || {})));
router.get('/services/:id/slots', j((req) => nearby.slots(req.identityActor, req.params.id, req.query)));
router.post('/services/:id/bookings', bookLimit, j((req) => nearby.book(req.identityActor, req.params.id, req.body || {}), 201));
router.get('/bookings', j((req) => nearby.bookings(req.identityActor, req.query)));
router.get('/bookings/:id', j((req) => nearby.booking(req.identityActor, req.params.id)));
router.post('/bookings/:id/pay', bookLimit, j((req) => nearby.payAgain(req.identityActor, req.params.id, req.body || {})));
router.post('/bookings/:id/payment/check', j((req) => nearby.checkPayment(req.identityActor, req.params.id)));
router.post('/bookings/:id/cancel', j((req) => nearby.cancel(req.identityActor, req.params.id, req.body || {})));
router.post('/bookings/:id/complete', serviceLimit, j((req) => nearby.complete(req.identityActor, req.params.id, req.body || {})));
// Car rental (CAR_RENTAL.md): vehicles, the owner's fleet and the rental steps; payment, cancel and the booking views are the bookings' own.
router.get('/rentals/vehicles', searchLimit, j((req) => rentals.vehicles(req.identityActor, req.query)));
router.get('/rentals/mine', j((req) => rentals.mine(req.identityActor)));
router.put('/rentals/agreement', serviceLimit, j((req) => rentals.updateAgreement(req.identityActor, req.body || {})));
router.post('/rentals/vehicles', serviceLimit, j((req) => rentals.create(req.identityActor, req.body || {}), 201));
router.get('/rentals/vehicles/:id', j((req) => rentals.vehicle(req.identityActor, req.params.id)));
router.put('/rentals/vehicles/:id', serviceLimit, j((req) => rentals.update(req.identityActor, req.params.id, req.body || {})));
router.delete('/rentals/vehicles/:id', serviceLimit, j((req) => rentals.remove(req.identityActor, req.params.id)));
router.post('/rentals/vehicles/:id/images', serviceLimit, ...upload.single('image'), j((req) => rentals.addImage(req.identityActor, req.params.id, req.body || {}, req.file), 201));
router.delete('/rentals/vehicles/:id/images/:imageId', serviceLimit, j((req) => rentals.removeImage(req.identityActor, req.params.id, req.params.imageId)));
router.post('/rentals/vehicles/:id/blocks', serviceLimit, j((req) => rentals.addBlock(req.identityActor, req.params.id, req.body || {}), 201));
router.delete('/rentals/vehicles/:id/blocks/:blockId', serviceLimit, j((req) => rentals.removeBlock(req.identityActor, req.params.id, req.params.blockId)));
router.post('/rentals/vehicles/:id/price', priceLimit, j((req) => rentals.price(req.identityActor, req.params.id, req.body || {})));
router.post('/rentals/vehicles/:id/bookings', bookLimit, j((req) => rentals.book(req.identityActor, req.params.id, req.body || {}), 201));
router.post('/rentals/bookings/:id/accept', serviceLimit, j((req) => rentals.accept(req.identityActor, req.params.id)));
router.post('/rentals/bookings/:id/photos', serviceLimit, ...upload.single('image'), j((req) => rentals.addPhoto(req.identityActor, req.params.id, req.query, req.body || {}, req.file), 201));
router.post('/rentals/bookings/:id/handover', serviceLimit, j((req) => rentals.handover(req.identityActor, req.params.id, req.body || {})));
router.post('/rentals/bookings/:id/return', serviceLimit, j((req) => rentals.recordReturn(req.identityActor, req.params.id, req.body || {})));
router.post('/rentals/bookings/:id/charges', bookLimit, j((req) => rentals.answerCharges(req.identityActor, req.params.id, req.body || {})));
// Quotations (QUOTATION services) and price changes after booking (NEARBY_SERVICES_MENU.md).
router.post('/services/:id/quote-requests', bookLimit, j((req) => nearby.requestQuote(req.identityActor, req.params.id, req.body || {}), 201));
router.post('/bookings/:id/quote', serviceLimit, j((req) => nearby.sendQuote(req.identityActor, req.params.id, req.body || {})));
router.post('/bookings/:id/accept-quote', bookLimit, j((req) => nearby.acceptQuote(req.identityActor, req.params.id, req.body || {})));
router.post('/bookings/:id/adjustments', serviceLimit, j((req) => nearby.proposeAdjustment(req.identityActor, req.params.id, req.body || {}), 201));
router.post('/bookings/:id/adjustments/:adjustmentId/answer', bookLimit, j((req) => nearby.answerAdjustment(req.identityActor, req.params.id, req.params.adjustmentId, req.body || {})));

module.exports = router;
