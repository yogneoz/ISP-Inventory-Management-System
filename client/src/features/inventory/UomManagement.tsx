import React, { useState, useEffect } from 'react';
import { useActivationKey } from '../../components/common/KeepMounted';
import { UnitOfMeasure, User } from '../../types';
import { Ruler, Plus, Edit2, Trash2, X, CheckCircle2 } from 'lucide-react';
import { isOperationAllowed } from '../../utils/permissions';
import { api } from '../../services/api';
import { useDialog } from '../../components/common/DialogProvider';
import { FilterCard } from '../../components/common/FilterCard';
import { ModalPanel } from '../../components/common/ModalPanel';
import { PageHeader } from '../../components/common/PageHeader';
import { LoadStateNotice } from '../../components/common/LoadStateNotice';

interface UomManagementProps {
  currentUser?: User | null;
}

export const UomManagement: React.FC<UomManagementProps> = ({ currentUser }) => {
  const { confirm: confirmDialog } = useDialog();
  const canManageUom = isOperationAllowed('uom-manage', currentUser?.role);
  const [uoms, setUoms] = useState<UnitOfMeasure[]>([]);
  const [loading, setLoading] = useState(true);
  // A failed read must not render as "no units defined" (DF-11).
  const [loadError, setLoadError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingUom, setEditingUom] = useState<UnitOfMeasure | null>(null);

  const [name, setName] = useState('');
  const [symbol, setSymbol] = useState('');
  const [type, setType] = useState<UnitOfMeasure['type']>('Count');
  const [isBaseUnit, setIsBaseUnit] = useState(false);

  const loadUoms = async () => {
    try {
      setLoading(true);
      const data = await api.getUoms();
      setUoms(data || []);
      setLoadError('');
    } catch (err: any) {
      console.error('Failed to load UOMs:', err);
      setLoadError(err?.message || 'The unit-of-measure list could not be read.');
    } finally {
      setLoading(false);
    }
  };

  // Refetch on every tab re-activation (keep-mounted replacement for the old remount refetch).
  const activationKey = useActivationKey('uom-management');

  useEffect(() => {
    loadUoms();
  }, [activationKey]);

  const filteredUoms = uoms.filter(
    (u) =>
      (u?.name || '').toLowerCase().includes((searchQuery || '').toLowerCase()) ||
      (u?.symbol || '').toLowerCase().includes((searchQuery || '').toLowerCase()) ||
      (u?.type || '').toLowerCase().includes((searchQuery || '').toLowerCase())
  );

  const openCreateModal = () => {
    setEditingUom(null);
    setName('');
    setSymbol('');
    setType('Count');
    setIsBaseUnit(false);
    setIsModalOpen(true);
  };

  const openEditModal = (u: UnitOfMeasure) => {
    setEditingUom(u);
    setName(u.name);
    setSymbol(u.symbol);
    setType(u.type);
    setIsBaseUnit(!!u.isBaseUnit);
    setIsModalOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !symbol.trim()) return;

    try {
      if (editingUom) {
        await api.updateUom(editingUom.id, { name, symbol, type, isBaseUnit });
      } else {
        await api.createUom({ name, symbol, type, isBaseUnit });
      }
      setIsModalOpen(false);
      await loadUoms();
    } catch (err) {
      console.error('Failed to save UOM:', err);
    }
  };

  const handleDelete = async (id: string) => {
    if (await confirmDialog('Are you sure you want to delete this Unit of Measure?')) {
      try {
        await api.deleteUom(id);
        await loadUoms();
      } catch (err) {
        console.error('Failed to delete UOM:', err);
      }
    }
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <PageHeader
        title="Unit of Measure (UoM) Management"
        description={
          loadError && uoms.length === 0
            ? 'Unit-of-measure list unavailable — retry below'
            : `${uoms.length} defined units · Base: Pcs & Mtr · Count, Length, Package, Weight`
        }
        icon={<Ruler className="h-5 w-5 text-indigo-500" />}
        actions={
          canManageUom ? (
            <button
              type="button"
              onClick={openCreateModal}
              className="flex items-center gap-2 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 shadow-md transition-all cursor-pointer"
            >
              <Plus className="h-4 w-4" />
              <span>Add New UoM</span>
            </button>
          ) : null
        }
      />

      {/* No KPI cards here by design: this is a small master-data screen —
          its static facts (unit count, base unit, measurement types) belong
          in the page subtitle, not in fake-metric cards. */}
      {/* Filter bar — shared FilterCard for register consistency. */}
      <FilterCard
        searchPlaceholder="Search Unit Name, Symbol, or Type..."
        searchValue={searchQuery}
        onSearchApply={setSearchQuery}
        hasActiveFilters={Boolean(searchQuery)}
        onClearAll={() => setSearchQuery('')}
      />

      <LoadStateNotice
        subject="units of measure"
        loading={loading}
        error={loadError}
        hasCachedRows={uoms.length > 0}
        onRetry={loadUoms}
      />

      {/* Table */}
      <div className={`flex flex-col rounded-xl border shadow-md overflow-hidden bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
        <div className="bg-white dark:bg-[#0f1218] overflow-auto relative">
          <table className="w-full text-left text-xs border-collapse">
            <thead className={`sticky top-0 z-20 font-bold text-[10px] tracking-wider border-b shadow-2xs bg-slate-100 text-slate-700 border-slate-200 dark:bg-[#12161f] dark:text-slate-400 dark:border-slate-800`}>
              <tr>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit">UoM Symbol</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit">Unit Full Name</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit">Dimension Category</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit text-center">Standard Base Unit</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit text-center">Actions</th>
              </tr>
            </thead>
            <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
              {filteredUoms.length === 0 ? (
                <tr>
                  <td colSpan={5} className="p-6 text-center text-slate-500">
                    {loading
                      ? 'Loading units of measure…'
                      : loadError
                        ? 'The unit-of-measure list could not be loaded — use Retry above.'
                        : 'No Unit of Measure entries found.'}
                  </td>
                </tr>
              ) : (
                filteredUoms.map((u) => (
                  <tr key={u.id} className={`transition-colors hover:bg-slate-200 dark:hover:bg-slate-800/40`}>
                    <td className="px-2.5 py-1.5 font-mono font-bold text-indigo-600 dark:text-indigo-400">
                      {u.symbol}
                    </td>
                    <td className="px-2.5 py-1.5 font-bold text-slate-900 dark:text-white">
                      {u.name}
                    </td>
                    <td className="px-2.5 py-1.5">
                      <span className={`rounded-md px-2 py-0.5 text-[10px] font-medium border bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-300 dark:border-slate-800`}>
                        {u.type}
                      </span>
                    </td>
                    <td className="px-2.5 py-1.5 text-center font-mono">
                      {u.isBaseUnit ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/80 px-2 py-0.2 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold border border-emerald-300 dark:border-emerald-800">
                          <CheckCircle2 className="h-3 w-3" />
                          Base Unit
                        </span>
                      ) : (
                        <span className="text-slate-400 text-[10px]">Derived Unit</span>
                      )}
                    </td>
                    <td className="px-2.5 py-1.5 text-center">
                      {canManageUom ? (
                        <div className="flex items-center justify-center gap-1">
                          <button
                            onClick={() => openEditModal(u)}
                            title="Edit UoM"
                            className="p-1.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-slate-200 dark:hover:bg-slate-800 rounded transition-colors cursor-pointer"
                          >
                            <Edit2 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => handleDelete(u.id)}
                            title="Delete UoM"
                            className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded transition-colors cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : (
                        <span className="text-[10px] text-slate-400 italic">Read Only</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <ModalPanel
            label={editingUom ? 'Edit Unit of Measure' : 'Create Unit of Measure'}
            onClose={() => setIsModalOpen(false)}
            className={`w-full max-w-md rounded-2xl shadow-2xl border overflow-hidden bg-white border-slate-200 text-slate-700 dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-300`}
          >
            <div className={`flex items-center justify-between border-b p-4 border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/50`}>
              <h3 className={`font-bold text-sm text-slate-900 dark:text-white`}>
                {editingUom ? 'Edit Unit of Measure' : 'Create Unit of Measure'}
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setIsModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white rounded-lg cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-4 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">Unit Symbol / Code</label>
                  <input
                    type="text"
                    required
                    value={symbol}
                    onChange={(e) => setSymbol(e.target.value)}
                    placeholder="e.g. Pcs"
                    className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">Dimension Type</label>
                  <select
                    value={type}
                    onChange={(e) => setType(e.target.value as any)}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  >
                    <option value="Count">Count / Quantity</option>
                    <option value="Length">Length / Distance</option>
                    <option value="Weight">Weight / Mass</option>
                    <option value="Volume">Volume / Liquid</option>
                    <option value="Package">Package / Bundle</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold mb-1 opacity-80">Full Unit Name</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Pieces, Meters, Box"
                  className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                />
              </div>

              <div className="flex items-center gap-2 pt-1">
                <input
                  type="checkbox"
                  id="uom-base-check"
                  checked={isBaseUnit}
                  onChange={(e) => setIsBaseUnit(e.target.checked)}
                  className="rounded text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                />
                <label htmlFor="uom-base-check" className="text-xs cursor-pointer select-none">
                  Set as System Standard Base Unit
                </label>
              </div>

              <div className={`pt-3 border-t flex items-center justify-end gap-2 border-slate-200 dark:border-slate-800`}>
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium border-slate-300 text-slate-600 hover:bg-slate-200 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800`}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 shadow-md cursor-pointer"
                >
                  Save UoM
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}
    </div>
  );
};
