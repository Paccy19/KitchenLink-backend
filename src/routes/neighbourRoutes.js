const { Router } = require('express');
const asyncHandler = require('../utils/asyncHandler');
const requireIdentityAuth = require('../middleware/requireIdentityAuth');
const rateLimit = require('../middleware/rateLimit');
const upload = require('../middleware/upload');
const neighbourService = require('../services/neighbourService');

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
router.delete('/posts/:id', asyncHandler(async (req, res) => res.json(await neighbourService.deletePost(req.identityActor, req.params.id))));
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

module.exports = router;
