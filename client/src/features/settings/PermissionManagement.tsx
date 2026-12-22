import React, { useState, useEffect } from 'react';
import { User } from '../../types';
import { api } from '../../services/api';
import type { OperationPermissionOverrideUser } from '../../services/api';
import { getPermissionsMatrix, applyServerMatrix, DEFAULT_PERMISSIONS_MATRIX } from '../../utils/permissions';
import { PageHeader } from '../../components/common/PageHeader';
import { InfoCard } from '../../components/common/InfoCard';
import { LoadStateNotice } from '../../components/common/LoadStateNotice';
import { ModalPanel } from '../../components/common/ModalPanel';
import {
  ShieldCheck,
  Users,
  Info,
  Check,
  Save,
  RotateCcw,
  Search,
  ChevronDown,
  ChevronUp,
  CheckSquare,
  Square,
  Filter,
  Pencil,
} from 'lucide-react';

import { DEFAULT_GROUPS, type PermissionGroup } from './permissionGroups';

const ROLES: { key: string; title: string; badgeColor: string }[] = [
  { key: 'SUPER_ADMIN', title: 'Super Admin', badgeColor: 'bg-blue-600 text-white dark:bg-blue-500' },
  { key: 'INVENTORY_MANAGER', title: 'Inventory Manager', badgeColor: 'bg-purple-600 text-white dark:bg-purple-500' },
  { key: 'BRANCH_MANAGER', title: 'Branch Manager', badgeColor: 'bg-indigo-600 text-white dark:bg-indigo-500' },
  { key: 'FRONT_DESK', title: 'Front Desk', badgeColor: 'bg-teal-600 text-white dark:bg-teal-500' },
  { key: 'ACCOUNTANT', title: 'Accountant', badgeColor: 'bg-amber-600 text-white dark:bg-amber-500' },
  { key: 'HEAD_OFFICE_ADMIN', title: 'Sub Super Admin', badgeColor: 'bg-cyan-600 text-white dark:bg-cyan-500' },
  { key: 'HR_MANAGER', title: 'HR Manager', badgeColor: 'bg-emerald-600 text-white dark:bg-emerald-500' },
  { key: 'HR_OFFICER', title: 'HR Officer', badgeColor: 'bg-lime-600 text-white dark:bg-lime-500' },
  { key: 'PROCUREMENT_OFFICER', title: 'Procurement Officer', badgeColor: 'bg-rose-600 text-white dark:bg-rose-500' },
  { key: 'FIELD_TECHNICIAN', title: 'Field Technician', badgeColor: 'bg-emerald-600 text-white dark:bg-emerald-500' },
  { key: 'AUDITOR', title: 'Auditor', badgeColor: 'bg-violet-600 text-white dark:bg-violet-500' },
  { key: 'HR_SELF_SERVICE', title: 'HR Self Service', badgeColor: 'bg-slate-600 text-white dark:bg-slate-500' },
];

interface PermissionManagementProps {
  currentUser?: User | null;
  permissionsMatrix?: Record<string, Record<string, boolean>> | null;
  /**
   * Opens the per-person editor; the role matrix above only edits defaults.
   * A drill-down row passes the account and its operation so the editor can
   * land on the exception instead of making the admin find it again.
   */
  onOpenUserAccess?: (target?: { userId: string; operationId?: string }) => void;
}

export const PermissionManagement: React.FC<PermissionManagementProps> = ({
  currentUser,
  permissionsMatrix,
  onOpenUserAccess,
}) => {
  const [groups, setGroups] = useState<PermissionGroup[]>(() => {
    const savedMatrix = permissionsMatrix || getPermissionsMatrix();
    return DEFAULT_GROUPS.map((group) => ({
      ...group,
      operations: group.operations.map((op) => ({
        ...op,
        permissions: savedMatrix[op.id] || op.permissions,
      })),
    }));
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGroupFilter, setSelectedGroupFilter] = useState<string>('ALL');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [savedNotification, setSavedNotification] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  // DF-17: after a rejected save the editor re-reads the server matrix. If
  // THAT read fails, the server state is unknown — the rejected edits must not
  // be presented as recoverable, and Save stays disabled until a read works.
  const [matrixResyncError, setMatrixResyncError] = useState('');
  const [isResyncing, setIsResyncing] = useState(false);
  const saveBlocked = isSaving || isResyncing || Boolean(matrixResyncError);
  const isSuperAdmin = currentUser?.role === 'SUPER_ADMIN';

  // Matrix-cell drill-down: one operation + one role, loaded only on demand.
  const [drilldown, setDrilldown] = useState<{
    operationId: string;
    operationName: string;
    role: string;
    roleLabel: string;
  } | null>(null);
  const [drilldownUsers, setDrilldownUsers] = useState<OperationPermissionOverrideUser[]>([]);
  const [drilldownRoleAllowed, setDrilldownRoleAllowed] = useState(false);
  const [drilldownLoading, setDrilldownLoading] = useState(false);
  const [drilldownError, setDrilldownError] = useState('');
  const [drilldownRetry, setDrilldownRetry] = useState(0);

  // Re-sync the editor when the server-side matrix arrives from the bootstrap
  // payload after mount (otherwise the initializer would never see it).
  useEffect(() => {
    if (!permissionsMatrix) return;
    setGroups((prev) =>
      prev.map((group) => ({
        ...group,
        operations: group.operations.map((op) => ({
          ...op,
          permissions: permissionsMatrix[op.id] || op.permissions,
        })),
      }))
    );
  }, [permissionsMatrix]);

  useEffect(() => {
    if (!drilldown || !isSuperAdmin) return;
    let cancelled = false;
    setDrilldownUsers([]);
    setDrilldownError('');
    setDrilldownLoading(true);
    api.getOperationPermissionOverrides(drilldown.operationId, drilldown.role)
      .then((result) => {
        if (cancelled) return;
        setDrilldownUsers(result.users);
        setDrilldownRoleAllowed(result.roleAllowed);
      })
      .catch((err: any) => {
        if (!cancelled) {
          setDrilldownError(err?.message || 'The personal exceptions could not be read.');
        }
      })
      .finally(() => {
        if (!cancelled) setDrilldownLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [drilldown, drilldownRetry, isSuperAdmin]);

  // Toggle individual operation permission
  const togglePermission = (groupId: string, opId: string, role: string) => {
    setGroups((prev) =>
      prev.map((group) => {
        if (group.id === groupId) {
          return {
            ...group,
            operations: group.operations.map((op) => {
              if (op.id === opId) {
                return {
                  ...op,
                  permissions: {
                    ...op.permissions,
                    [role]: !op.permissions[role],
                  },
                };
              }
              return op;
            }),
          };
        }
        return group;
      })
    );
  };

  // Toggle all operations in a group for a specific role
  const toggleGroupRolePermissions = (groupId: string, role: string) => {
    setGroups((prev) =>
      prev.map((group) => {
        if (group.id === groupId) {
          const allChecked = group.operations.every((op) => op.permissions[role]);
          return {
            ...group,
            operations: group.operations.map((op) => ({
              ...op,
              permissions: {
                ...op.permissions,
                [role]: !allChecked,
              },
            })),
          };
        }
        return group;
      })
    );
  };

  // Toggle collapse/expand for a group
  const toggleGroupCollapse = (groupId: string) => {
    setCollapsedGroups((prev) => ({
      ...prev,
      [groupId]: !prev[groupId],
    }));
  };

  const resyncMatrixFromServer = async () => {
    setIsResyncing(true);
    try {
      const serverMatrix = await api.getPermissionsMatrix();
      setMatrixResyncError('');
      applyServerMatrix(serverMatrix);
    } catch (err: any) {
      setMatrixResyncError(err?.message || 'The server permission matrix could not be read.');
    } finally {
      setIsResyncing(false);
    }
  };

  const handleSave = () => {
    if (!isSuperAdmin || saveBlocked) return;
    const matrix: Record<string, Record<string, boolean>> = { ...getPermissionsMatrix() };
    groups.forEach((g) => {
      g.operations.forEach((op) => {
        matrix[op.id] = op.permissions;
      });
    });
    setIsSaving(true);
    setSaveError('');
    api.savePermissionsMatrix(matrix)
      .then(() => {
        // The server has committed the matrix — only now does the client
        // cache it (never before: a failed save must not leave the UI
        // believing permissions changed that the server rejected).
        applyServerMatrix(matrix);
        setSavedNotification(true);
        setTimeout(() => setSavedNotification(false), 3000);
      })
      .catch((err: any) => {
        setSaveError(err?.message || 'Failed to save permissions to the server.');
        // Re-sync the editor with what the server actually holds so the
        // rejected edits can never be mistaken for saved ones. A failed
        // re-read is reported (DF-17) instead of leaving the rejected edits
        // looking trustworthy.
        void resyncMatrixFromServer();
      })
      .finally(() => setIsSaving(false));
  };

  const handleReset = () => {
    if (!isSuperAdmin || saveBlocked) return;
    const matrix = DEFAULT_PERMISSIONS_MATRIX;
    setIsSaving(true);
    setSaveError('');
    api.savePermissionsMatrix(matrix)
      .then(() => {
        applyServerMatrix(matrix);
        setGroups(DEFAULT_GROUPS.map((g) => ({
          ...g,
          operations: g.operations.map((op) => ({
            ...op,
            permissions: { ...DEFAULT_PERMISSIONS_MATRIX[op.id] },
          })),
        })));
        setSavedNotification(true);
        setTimeout(() => setSavedNotification(false), 3000);
      })
      .catch((err: any) => {
        setSaveError(err?.message || 'Failed to reset permissions on the server.');
        void resyncMatrixFromServer();
      })
      .finally(() => setIsSaving(false));
  };

  // Filter groups and operations based on search & filter
  const filteredGroups = groups
    .filter((group) => selectedGroupFilter === 'ALL' || group.id === selectedGroupFilter)
    .map((group) => {
      const filteredOps = group.operations.filter(
        (op) =>
          (op?.operationName || '').toLowerCase().includes((searchQuery || '').toLowerCase()) ||
          (op?.description || '').toLowerCase().includes((searchQuery || '').toLowerCase()) ||
          (group?.category || '').toLowerCase().includes((searchQuery || '').toLowerCase())
      );
      return {
        ...group,
        operations: filteredOps,
      };
    })
    .filter((group) => group.operations.length > 0);

  const totalOpsCount = groups.reduce((acc, g) => acc + g.operations.length, 0);

  return (
    <div className="space-y-3">
      {/* Header — shared PageHeader (single h2 per screen rule) */}
      <PageHeader
        title="Role Permission Defaults"
        description={`The baseline every user with a role inherits. Personal grants, denies and sets live in User Access & Exceptions. Total operations: ${totalOpsCount}`}
        icon={<ShieldCheck className="h-5 w-5 text-blue-600 dark:text-blue-400" />}
        actions={
          <>
            <button
              type="button"
              onClick={handleReset}
              disabled={!isSuperAdmin || saveBlocked}
              className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold shadow-xs transition-colors border-slate-300 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 disabled:opacity-50 disabled:cursor-not-allowed ${isSuperAdmin && !isSaving ? 'cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-700' : ''}`}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset Defaults</span>
            </button>
            {!isSuperAdmin && (
              <span className="text-[11px] text-amber-600 dark:text-amber-400 font-semibold self-center">
                Only a Super Admin can save changes.
              </span>
            )}
            <button
              type="button"
              onClick={handleSave}
              disabled={!isSuperAdmin || saveBlocked}
              className="flex items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 px-4 py-1.5 text-xs font-bold text-white shadow-md shadow-blue-600/20 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Save className="h-4 w-4" />
              <span>{isSaving ? 'Saving…' : 'Save Permissions Matrix'}</span>
            </button>
          </>
        }
      />

      <InfoCard
        compact
        eyebrow="Role permissions"
        icon={<Info className="h-3.5 w-3.5" />}
        title="Role defaults apply to every account with this role"
        description="These toggles do not include one person's exceptions or assigned sets."
        actions={
          onOpenUserAccess ? (
            <button
              type="button"
              onClick={() => onOpenUserAccess()}
              className="cursor-pointer rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-50 dark:border-white/15 dark:bg-white/10 dark:text-white dark:hover:bg-white/20"
            >
              Open User Access &amp; Exceptions
            </button>
          ) : undefined
        }
      />

      {saveError && (
        <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-300 text-xs font-semibold flex items-center gap-2.5 shadow-xs">
          <span className="flex-shrink-0">⚠</span>
          <span>{saveError} Your local changes are shown but were not saved to the server.</span>
        </div>
      )}

      {matrixResyncError && (
        <LoadStateNotice
          subject="the server permission matrix"
          loading={isResyncing}
          error={matrixResyncError}
          onRetry={() => void resyncMatrixFromServer()}
          emptyNote=" Save stays disabled until the server matrix can be read."
          cachedNote=" Save stays disabled until the server matrix can be read."
        />
      )}

      {savedNotification && (
        <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-xs font-semibold flex items-center gap-2.5 shadow-xs">
          <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
          <span>Role permissions updated successfully across all {groups.length} operation groups and {totalOpsCount} functional modules!</span>
        </div>
      )}

      {/* Filter and Search Bar */}
      <div className={`p-3 rounded-2xl border shadow-xs flex flex-col md:flex-row items-center justify-start gap-3 bg-white border-slate-200 dark:bg-slate-900 dark:border-slate-800`}>
 <div className="relative w-full md:w-80 lg:w-96 shrink-0">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
          <input
            type="text"
            placeholder="Search operation name or description..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-10 pr-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none"
          />
        </div>

        <div className="flex items-center gap-2 w-full md:w-auto overflow-x-auto pb-1 md:pb-0">
          <Filter className="h-3.5 w-3.5 text-slate-400 flex-shrink-0" />
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap">Filter Group:</span>
          <button
            onClick={() => setSelectedGroupFilter('ALL')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
              selectedGroupFilter === 'ALL'
                ? 'bg-blue-600 text-white'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            All Groups ({groups.length})
          </button>
          {groups.map((group) => (
            <button
              key={group.id}
              onClick={() => setSelectedGroupFilter(group.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                selectedGroupFilter === group.id
                  ? 'bg-blue-600 text-white'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              {group.category}
            </button>
          ))}
        </div>
      </div>

      {/* Role Summary Badges Header */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {ROLES.map((role) => {
          let enabledCount = 0;
          groups.forEach((g) => {
            g.operations.forEach((op) => {
              if (op.permissions[role.key]) enabledCount++;
            });
          });
          const percentage = Math.round((enabledCount / totalOpsCount) * 100);

          return (
            <div
              key={role.key}
              className={`p-3.5 rounded-xl border shadow-xs flex items-center justify-between bg-white border-slate-200 dark:bg-slate-900 dark:border-slate-800`}
            >
              <div>
                <span className={`inline-block px-2.5 py-0.5 rounded-full text-[10px] font-extrabold ${role.badgeColor}`}>
                  {role.title}
                </span>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 font-medium">
                  {enabledCount} of {totalOpsCount} Operations Allowed
                </p>
              </div>
              <div className="text-right">
                <span className="text-base font-bold text-slate-900 dark:text-slate-100">{percentage}%</span>
              </div>
            </div>
          );
        })}
      </div>

      {/* Group-Wise Permission Cards */}
      <div className="space-y-3">
        {filteredGroups.length === 0 ? (
          <div className={`p-8 text-center rounded-2xl border text-xs bg-white border-slate-200 text-slate-500 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-400`}>
            No operations found matching your search filter "{searchQuery}".
          </div>
        ) : (
          filteredGroups.map((group) => {
            const GroupIcon = group.icon;
            const isCollapsed = collapsedGroups[group.id];

            return (
              <div
                key={group.id}
                className={`rounded-2xl border shadow-xs overflow-hidden transition-all ${group.borderColor} bg-white dark:bg-slate-900`}
              >
                {/* Group Header */}
                <div
                  className={`p-4 ${group.bgColor} border-b ${group.borderColor} flex flex-col md:flex-row md:items-center justify-between gap-3`}
                >
                  {/* The whole heading is a collapse toggle; give it the same
                      keyboard contract the Collapse button already has. */}
                  <div
                    className="flex items-center gap-3 cursor-pointer rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
                    role="button"
                    tabIndex={0}
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleGroupCollapse(group.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        toggleGroupCollapse(group.id);
                      }
                    }}
                  >
                    <div className={`p-2.5 rounded-xl shadow-xs ${group.color} bg-white dark:bg-slate-800`}>
                      <GroupIcon className="h-5 w-5" />
                    </div>
                    <div>
                      <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                        <span>{group.category}</span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                          {group.operations.length} Operations
                        </span>
                      </h3>
                      <p className="text-slate-600 dark:text-slate-400 text-xs mt-0.5">{group.description}</p>
                    </div>
                  </div>

                  <div className="flex items-center justify-between md:justify-end gap-3 pt-2 md:pt-0 border-t md:border-t-0 border-slate-200/60 dark:border-slate-800">
                    <button
                      onClick={() => toggleGroupCollapse(group.id)}
                      className="flex items-center gap-1 py-1 text-xs font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 cursor-pointer"
                    >
                      {isCollapsed ? (
                        <>
                          <span>Expand</span>
                          <ChevronDown className="h-4 w-4" />
                        </>
                      ) : (
                        <>
                          <span>Collapse</span>
                          <ChevronUp className="h-4 w-4" />
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {/* Operations Table under Group */}
                {!isCollapsed && (
                  <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-100/90 dark:bg-slate-800/80 text-slate-700 dark:text-slate-300 font-bold text-[10px] tracking-wider border-b border-slate-200 dark:border-slate-700">
                        <tr>
                          <th className="px-2.5 py-1.5 w-1/3">Operation & Description</th>
                          {ROLES.map((role) => {
                            const allChecked = group.operations.every((op) => op.permissions[role.key]);
                            return (
                              <th key={role.key} className="px-2.5 py-1.5 text-center">
                                <div className="flex flex-col items-center gap-1">
                                  <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-extrabold ${role.badgeColor}`}>
                                    {role.title}
                                  </span>
                                  <button
                                    onClick={() => toggleGroupRolePermissions(group.id, role.key)}
                                    title={`Toggle all ${group.category} operations for ${role.title}`}
                                    className="inline-flex items-center gap-1 py-1 text-[10px] text-blue-600 dark:text-blue-400 hover:underline font-medium cursor-pointer"
                                  >
                                    {allChecked ? <CheckSquare className="h-3 w-3" /> : <Square className="h-3 w-3" />}
                                    <span>{allChecked ? 'Disable All' : 'Enable All'}</span>
                                  </button>
                                </div>
                              </th>
                            );
                          })}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {group.operations.map((op) => (
                          <tr
                            key={op.id}
                            className="hover:bg-slate-100/80 dark:hover:bg-slate-800/40 transition-colors"
                          >
                            <td className="p-2.5">
                              <div className="font-bold text-slate-900 dark:text-slate-100 text-xs">
                                {op.operationName}
                              </div>
                              <div className="text-slate-500 dark:text-slate-400 text-[11px] mt-0.5">
                                {op.description}
                              </div>
                            </td>
                            {ROLES.map((role) => {
                              const isChecked = op.permissions[role.key];
                              return (
                                <td key={role.key} className="p-2.5 text-center align-middle">
                                  <label className="inline-flex items-center justify-center cursor-pointer p-1.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors">
                                    <input
                                      type="checkbox"
                                      checked={isChecked}
                                      onChange={() => togglePermission(group.id, op.id, role.key)}
                                      className="h-4 w-4 rounded border-slate-300 dark:border-slate-700 text-blue-600 focus:ring-blue-500 cursor-pointer"
                                    />
                                  </label>
                                  {isSuperAdmin && role.key !== 'SUPER_ADMIN' && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setDrilldownRetry(0);
                                        setDrilldown({
                                          operationId: op.id,
                                          operationName: op.operationName,
                                          role: role.key,
                                          roleLabel: role.title,
                                        });
                                      }}
                                      title={`Show users whose personal access differs from ${role.title} for this operation`}
                                      aria-label={`Show personal exceptions for ${op.operationName} and ${role.title}`}
                                      className="mx-auto mt-0.5 flex items-center gap-1 rounded px-1 py-0.5 text-[10px] font-semibold text-slate-500 transition-colors hover:bg-indigo-50 hover:text-indigo-700 dark:text-slate-400 dark:hover:bg-indigo-950/40 dark:hover:text-indigo-300"
                                    >
                                      <Users className="h-3 w-3" />
                                      Users
                                    </button>
                                  )}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {drilldown && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
          <ModalPanel
            label={`Personal exceptions for ${drilldown.operationName}`}
            onClose={() => setDrilldown(null)}
            className="w-full max-w-2xl rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-[#0f1218] dark:text-white"
          >
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
              <div className="min-w-0">
                <h3 className="flex items-center gap-2 text-base font-bold">
                  <Users className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
                  Personal exceptions
                </h3>
                <p className="mt-0.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                  {drilldown.operationName}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDrilldown(null)}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[10px] font-bold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
              >
                Close
              </button>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2 text-[10px]">
              <span className="rounded-full bg-slate-200 px-2 py-0.5 font-extrabold text-slate-700 dark:bg-slate-700 dark:text-slate-200">
                {drilldown.roleLabel}
              </span>
              {!drilldownLoading && !drilldownError && (
                <>
                  <span
                    className={
                      drilldownRoleAllowed
                        ? 'rounded-full bg-emerald-100 px-2 py-0.5 font-bold text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300'
                        : 'rounded-full bg-slate-200 px-2 py-0.5 font-bold text-slate-700 dark:bg-slate-700 dark:text-slate-200'
                    }
                  >
                    Role default: {drilldownRoleAllowed ? 'allowed' : 'denied'}
                  </span>
                  <span className="font-semibold text-slate-500 dark:text-slate-400">
                    {drilldownUsers.length} differing account{drilldownUsers.length === 1 ? '' : 's'}
                  </span>
                </>
              )}
            </div>

            <p className="mt-2 text-[10px] leading-4 text-slate-500 dark:text-slate-400">
              Active direct grants or denies that change this role&apos;s answer. Based on the last saved role
              matrix. Permission-set grants and branch scope are separate.
            </p>

            <div className="mt-3 max-h-[55vh] space-y-2 overflow-y-auto">
              {drilldownLoading ? (
                <p className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-center text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-800/40 dark:text-slate-400">
                  Reading personal exceptions…
                </p>
              ) : drilldownError ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-[11px] font-semibold text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300"
                >
                  <span>{drilldownError}</span>
                  <button
                    type="button"
                    onClick={() => setDrilldownRetry((current) => current + 1)}
                    className="font-bold underline underline-offset-2"
                  >
                    Retry
                  </button>
                </div>
              ) : drilldownUsers.length === 0 ? (
                <p className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-center text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-800/40 dark:text-slate-400">
                  No active personal exception changes the {drilldown.roleLabel} default for this operation.
                </p>
              ) : (
                drilldownUsers.map((user) => (
                  <div
                    key={user.userId}
                    className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-800/40"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-bold text-slate-900 dark:text-slate-100">
                          {user.name}
                        </p>
                        <p className="truncate text-[10px] text-slate-500 dark:text-slate-400">
                          {user.email}
                        </p>
                      </div>
                      <span
                        className={
                          user.effect === 'grant'
                            ? 'rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300'
                            : 'rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800 dark:bg-rose-950/50 dark:text-rose-300'
                        }
                      >
                        {user.effect === 'grant' ? 'Personal grant' : 'Personal deny'}
                      </span>
                    </div>
                    <p className="mt-1.5 text-[11px] leading-4 text-slate-700 dark:text-slate-300">
                      {user.reason}
                    </p>
                    <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                      {user.expiresAt
                        ? `Expires ${new Date(user.expiresAt).toLocaleDateString()}`
                        : 'No expiry'}
                    </p>
                    {onOpenUserAccess && (
                      <div className="mt-2 flex justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            onOpenUserAccess({
                              userId: user.userId,
                              operationId: drilldown.operationId,
                            });
                            setDrilldown(null);
                          }}
                          aria-label={`Edit access for ${user.name} at ${drilldown.operationName}`}
                          className="inline-flex items-center gap-1 rounded-lg border border-indigo-300 bg-white px-2 py-1 text-[10px] font-bold text-indigo-700 transition-colors hover:bg-indigo-50 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300 dark:hover:bg-indigo-900/40"
                        >
                          <Pencil className="h-3 w-3" />
                          Edit access
                        </button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </ModalPanel>
        </div>
      )}
    </div>
  );
};
