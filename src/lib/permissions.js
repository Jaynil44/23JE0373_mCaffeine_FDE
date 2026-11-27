// Authorization rules in ONE place. Pure functions (user, po) -> decision, so they are
// unit-tested (test/permissions.test.js) and every route calls them before touching data.
//
// Status codes:
//   401 no valid login                       (middleware requireLogin, src/middleware/auth.js)
//   404 PO you are not allowed to see        (we don't reveal that someone else's PO exists)
//   403 you can see it but the action is not yours (wrong role, or deciding your own PO)
//   409 right person, wrong state            (editing a SUBMITTED PO, approving twice)

const isCreator = (u) => u.roles.includes('CREATOR');
const isApprover = (u) => u.roles.includes('APPROVER');
const owns = (u, po) => Number(po.creator_id) === Number(u.id);

const EDITABLE = ['DRAFT', 'REJECTED'];
const allow = { ok: true };
const deny = (status, message) => ({ ok: false, status, message });
const NOT_FOUND = deny(404, 'PO not found.');

// Who can open a PO: its creator; approvers for anything already sent for a decision.
// Drafts stay private to their creator.
function canView(user, po) {
  if (!po) return false;
  if (owns(user, po)) return true;
  return isApprover(user) && po.status !== 'DRAFT';
}

function authorize(action, user, po) {
  switch (action) {
    case 'create':
      return isCreator(user) ? allow : deny(403, 'Only Creators can create POs.');

    case 'view':
      return canView(user, po) ? allow : NOT_FOUND;

    case 'edit':
    case 'submit':
    case 'delete': {
      if (!canView(user, po)) return NOT_FOUND;
      if (!owns(user, po)) return deny(403, 'Only the PO\'s creator can change it. Approvers do not edit PO contents.');
      if (!isCreator(user)) return deny(403, 'Only Creators can change POs.');
      if (action === 'delete') {
        return po.status === 'DRAFT' ? allow : deny(409, 'Only a draft that was never submitted can be deleted.');
      }
      if (!EDITABLE.includes(po.status)) {
        return deny(409, `This PO is ${po.status} and locked. It can only be changed while DRAFT or REJECTED.`);
      }
      return allow;
    }

    case 'approve':
    case 'reject': {
      if (!isApprover(user)) return deny(403, 'Only Approvers can approve or reject POs.');
      if (!canView(user, po)) return NOT_FOUND;
      if (owns(user, po)) return deny(403, 'You cannot approve or reject a PO you created.');
      if (po.status !== 'SUBMITTED') return deny(409, `Only a SUBMITTED PO can be decided; this one is ${po.status}.`);
      return allow;
    }

    default:
      return deny(403, 'Not allowed.');
  }
}

module.exports = { authorize, canView, isCreator, isApprover, EDITABLE };
