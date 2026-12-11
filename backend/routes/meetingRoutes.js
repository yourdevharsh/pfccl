import express from "express";
import { asyncRoute, sendData } from "../utils/http.js";

import {
  createMeeting,
  deleteMeeting,
  updateMeeting,
} from "../services/meetings/meetingService.js";
import { getMeetingDashboard } from "../services/meetings/meetingDashboardService.js";
import { getMeetingEvents } from "../services/meetings/meetingEventsService.js";
import {
  listCompanyMeetings,
  recordEarlyBoardMeeting,
} from "../services/meetings/meetingService.js";

import { assertSafeSegment } from "../utils/pathSafety.js";
import { requirePermission } from "../services/auth.js";
import { PERMISSIONS } from "../services/authorization.js";
import { readLimiter, writeLimiter } from "../middleware/rateLimiters.js";

const router = express.Router();

router.get(
  "/meetings/dashboard",
  readLimiter,
  asyncRoute(async (_req, res) => {
    sendData(res, await getMeetingDashboard());
  }),
);

router.get(
  "/meetings/events",
  readLimiter,
  asyncRoute(async (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days) || 365, 7), 730);
    const overdueDays = Math.min(
      Math.max(Number(req.query.overdueDays) || 30, 7),
      180,
    );
    sendData(res, await getMeetingEvents({ days, overdueDays }));
  }),
);

router.get(
  "/companies/:companyId/meetings",
  readLimiter,
  asyncRoute(async (req, res) => {
    assertSafeSegment(req.params.companyId, "company id");
    sendData(res, await listCompanyMeetings(req.params.companyId));
  }),
);

router.post(
  "/companies/:companyId/meetings/board/early",
  requirePermission(PERMISSIONS.CREATE_MEETING),
  writeLimiter,
  asyncRoute(async (req, res) => {
    assertSafeSegment(req.params.companyId, "company id");
    sendData(
      res,
      await recordEarlyBoardMeeting(req.params.companyId, req.body?.heldDate),
      201,
    );
  }),
);

router.post(
  "/companies/:companyId/meetings",
  requirePermission(PERMISSIONS.CREATE_MEETING),
  writeLimiter,
  asyncRoute(async (req, res) => {
    assertSafeSegment(req.params.companyId, "company id");
    sendData(
      res,
      await createMeeting(req.params.companyId, req.body || {}),
      201,
    );
  }),
);

router.patch(
  "/companies/:companyId/meetings/:meetingId",
  requirePermission(PERMISSIONS.UPDATE_MEETING),
  writeLimiter,
  asyncRoute(async (req, res) => {
    assertSafeSegment(req.params.companyId, "company id");
    assertSafeSegment(req.params.meetingId, "meeting id");
    sendData(
      res,
      await updateMeeting(
        req.params.companyId,
        req.params.meetingId,
        req.body || {},
      ),
    );
  }),
);

router.delete(
  "/companies/:companyId/meetings/:meetingId",
  requirePermission(PERMISSIONS.DELETE_MEETING),
  writeLimiter,
  asyncRoute(async (req, res) => {
    assertSafeSegment(req.params.companyId, "company id");
    assertSafeSegment(req.params.meetingId, "meeting id");
    await deleteMeeting(req.params.companyId, req.params.meetingId);
    res.status(204).end();
  }),
);

export default router;
