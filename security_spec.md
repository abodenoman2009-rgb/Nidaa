# Firestore Security Specification (Phase 0)

## 1. Data Invariants
1. **PII Isolation**: Private user emails and privacy settings live in `/users/{uid}` and are readable/writable exclusively by the owning verified user (`request.auth.uid == uid`). Public discoverable fields (`username`, `displayName`, `avatarUrl`, `presence`) live in `/publicProfiles/{uid}` with zero PII.
2. **Caller Identity Integrity**: Users cannot spoof `callerUid`, `senderUid`, `requesterUid`, or `ownerUid`. On create, every actor field must strictly equal `request.auth.uid`.
3. **Master Gate Subcollections**: Access to `/conversations/{conversationId}/messages/{messageId}` and `/calls/{callId}/participants/{participantUid}` strictly requires parent document membership via `get(...)`.
4. **Terminal Call Locking**: Once a call reaches `ended`, `rejected`, or `missed`, no client update can reopen or mutate its status.
5. **Temporal & ID Integrity**: All document IDs match `^[a-zA-Z0-9_\-]+$` (`<= 128` or `<= 260` for composite pair IDs), strings are bounded in length, and `createdAt`/`updatedAt` timestamps must equal `request.time`.

## 2. "Dirty Dozen" Adversarial Payloads
1. **Unverified Email Create**: Attempt to create `/users/u1` with `email_verified: false` -> `PERMISSION_DENIED`.
2. **PII Cross-Read**: User `u2` reads `/users/u1` -> `PERMISSION_DENIED`.
3. **Shadow Field Injection**: Create `/publicProfiles/u1` with extra `isAdmin: true` field -> `PERMISSION_DENIED`.
4. **UID Spoofing on Profile**: User `u2` writes `/publicProfiles/u1` -> `PERMISSION_DENIED`.
5. **Caller Identity Spoofing**: User `u2` creates `/calls/c1` with `callerUid: "u1"` -> `PERMISSION_DENIED`.
6. **Message Sender Spoofing**: User `u2` creates message in `/conversations/u1_u2/messages/m1` with `senderUid: "u1"` -> `PERMISSION_DENIED`.
7. **Unauthorized Message Read**: User `u3` reads `/conversations/u1_u2/messages/m1` -> `PERMISSION_DENIED`.
8. **Terminal State Reopen**: User updates `/calls/c1` from `status: "ended"` back to `status: "active"` -> `PERMISSION_DENIED`.
9. **Oversized ID Poisoning**: Create document with 300-character ID or invalid `/` characters -> `PERMISSION_DENIED`.
10. **Blanket List Query Scraping**: Unscoped `list` on `/users` or `/calls` without `participantIds` filter -> `PERMISSION_DENIED`.
11. **Backdated Timestamp**: Create message with `createdAt` in the past instead of `request.time` -> `PERMISSION_DENIED`.
12. **Immutable Field Mutation**: Update `/calls/c1` changing `callerUid` or `createdAt` -> `PERMISSION_DENIED`.
