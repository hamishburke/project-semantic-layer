---
type: research
---
# Key rotation for signed cookies

Rotating secrets without invalidating live credentials requires a verification window in which both the new and the previous secret are accepted. Systems that switch keys atomically force every client to re-authenticate.

Recommended practice: keep at most two active secrets, sign with the newest, verify against both.
