/**
 * The admin team (owner only, `team:manage`): members, invitations and roles.
 */
const asyncHandler = require('../utils/asyncHandler');
const teamService = require('../services/teamService');

/** GET /admin/team */
const list = asyncHandler(async (req, res) => res.json(await teamService.list()));

/** POST /admin/team/invitations (201) */
const invite = asyncHandler(async (req, res) => res.status(201).json(await teamService.invite(req.admin, req.body, req)));

/** POST /admin/team/:memberId/resend-invitation */
const resendInvitation = asyncHandler(async (req, res) => res.json(await teamService.resendInvitation(req.admin, req.params.memberId, req)));

/** PATCH /admin/team/:memberId/role */
const changeRole = asyncHandler(async (req, res) => res.json(await teamService.changeRole(req.admin, req.params.memberId, req.body, req)));

/** POST /admin/team/:memberId/deactivate */
const deactivate = asyncHandler(async (req, res) => res.json(await teamService.deactivate(req.admin, req.params.memberId, req)));

/** POST /admin/team/:memberId/reactivate */
const reactivate = asyncHandler(async (req, res) => res.json(await teamService.reactivate(req.admin, req.params.memberId, req.body, req)));

/** DELETE /admin/team/:memberId */
const remove = asyncHandler(async (req, res) => res.json(await teamService.remove(req.admin, req.params.memberId, req)));

module.exports = { list, invite, resendInvitation, changeRole, deactivate, reactivate, remove };
