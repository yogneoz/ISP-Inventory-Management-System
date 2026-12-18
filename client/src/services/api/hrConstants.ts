/**
 * Small HR API constants that eager/lazy UI modules share.
 *
 * Kept out of `hr.ts` so importing a limit (e.g. the document upload cap in
 * the lazy documents dialog) does not pull the whole HR API module into that
 * chunk or the startup graph.
 */

/** Mirrors the server ceilings checked before the request is sent. */
export const HR_PROFILE_MAX_ROWS = {
  familyMembers: 20,
  experience: 20,
  qualifications: 20,
  references: 10,
} as const;

/** Mirrors the server's accepted blood groups. */
export const HR_BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'] as const;

/** Employee document upload ceiling (5 MB), mirrored from the server. */
export const HR_DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;
