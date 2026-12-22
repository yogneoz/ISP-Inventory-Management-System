import React, { useState, useEffect } from 'react';
import { CustomerDeviceRecord, Branch, Product, SerialLog, User, ApprovalRequest } from '../../types';
import { formatDualDate, convertADToBS, formatBSDate } from '../../utils/nepaliCalendar';
import { warrantyStatusLabel } from '../../../../shared/warrantyTerm';
import { isOperationAllowed, getAllowedBranches } from '../../utils/permissions';
import { exportToCSV } from '../../utils/exportUtils';
import { KpiStrip } from '../../components/common/KpiStrip';
import { LoadStateNotice } from '../../components/common/LoadStateNotice';
import { PageHeader } from '../../components/common/PageHeader';
import {
  Search,
  Plus,
  Barcode,
  Wifi,
  MapPin,
  Phone,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Copy,
  Check,
  X,
  Clock,
  ShieldCheck,
  ShieldAlert,
  RefreshCw,
  Send,
  Lock,
  ExternalLink,
  UserCheck,
  Download,
} from 'lucide-react';
import { useServerPageClamp, TablePagination } from '../../components/common/TablePagination';
import { useFilterPageReset } from '../../utils/useFilterPageReset';
import { useDialog } from '../../components/common/DialogProvider';
import { api } from '../../services/api';
import { DeviceSerialInput, findRegisterRow } from '../../components/common/DeviceSerialInput';
import { CustomerPicker } from '../../components/common/CustomerPicker';
import {
  describeReplacementRefusal,
  isSerialLookupNotFound,
  SERIAL_LOOKUP_FAILED_MESSAGE,
} from '../../utils/serialRefusal';
import { normalizeMacAddress } from '../../../../shared/macAddress';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useDeferredKey } from '../../components/common/KeepMounted';

interface CustomersManagementProps {
  selectedBranchId: string;
  dateMode: 'BS' | 'AD';
  autoOpenModal?: boolean;
  currentUser?: User | null;
  onCreateCustomerDevice: (record: Omit<CustomerDeviceRecord, 'id'>) => Promise<void>;
  onUpdateStatus: (id: string, status: CustomerDeviceRecord['status']) => Promise<void>;
  onExchangeSuccess?: () => Promise<void>;
  onRequestApproval?: (request: Omit<ApprovalRequest, 'id' | 'requestNumber' | 'status' | 'requestedAtAD' | 'requestedAtBS'>) => Promise<void>;
  onCancelApproval?: (id: string) => Promise<void>;
  onNavigateToMaster?: () => void;
  /**
   * Register-refresh counter for this screen's own server-paged device read.
   * The device register is fed by its own paged GET, so a bootstrap-slice
   * refresh does not move it: without this key an approved disconnect (or any
   * CPE mutation made elsewhere) left the row showing its pre-mutation status
   * until a full page reload.
   */
  sseRefreshKey?: number;
}

export const CustomersManagement: React.FC<CustomersManagementProps> = ({
  selectedBranchId,
  dateMode,
  autoOpenModal = false,
  currentUser,
  onCreateCustomerDevice,
  onUpdateStatus,
  onExchangeSuccess,
  onRequestApproval,
  onCancelApproval,
  onNavigateToMaster,
  sseRefreshKey: rawSseRefreshKey = 0,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { approvalRequests, branches, products } = useBootstrapData();
  const sseRefreshKey = useDeferredKey('customer-devices', rawSseRefreshKey);
  const { alert: alertDialog } = useDialog();
  const canManageCustomers = isOperationAllowed('customers-manage', currentUser?.role);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedStatus, setSelectedStatus] = useState<string>('ALL');
  const [isModalOpen, setIsModalOpen] = useState(autoOpenModal);
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const [viewingRecord, setViewingRecord] = useState<CustomerDeviceRecord | null>(null);

  // Approval Request Modal State
  const [approvalTarget, setApprovalTarget] = useState<{
    record: CustomerDeviceRecord;
    targetStatus: CustomerDeviceRecord['status'];
  } | null>(null);
  const [approvalReason, setApprovalReason] = useState('');
  const [approvalRestock, setApprovalRestock] = useState(true);
  const [isSubmittingApproval, setIsSubmittingApproval] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Cancellation State
  const [cancellingRequestId, setCancellingRequestId] = useState<string | null>(null);
  const [confirmCancelTarget, setConfirmCancelTarget] = useState<{
    request: ApprovalRequest;
    record: CustomerDeviceRecord;
  } | null>(null);

  // VOL-4b: the register is SERVER-paged. The old read fetched every match and
  // paged the filtered copy in the browser, so the server still transferred a
  // national table on each keystroke — the exact cost this item removes.
  const [customerDevicesRows, setCustomerDevicesRows] = useState<CustomerDeviceRecord[]>([]);
  const [devicesFetchError, setDevicesFetchError] = useState('');
  const [devicesFetchLoading, setDevicesFetchLoading] = useState(false);
  const [devicesRetryKey, setDevicesRetryKey] = useState(0);
  const [devicesPage, setDevicesPage] = useState(1);
  const [devicesPageSize, setDevicesPageSize] = useState(15);
  const [devicesTotalItems, setDevicesTotalItems] = useState(0);
  const [isExporting, setIsExporting] = useState(false);
  // `null` until the overview read lands; the cards render "—" rather than a
  // confident zero while it is unknown (or failed).
  const [deviceTotal, setDeviceTotal] = useState<number | null>(null);
  const [deviceCounts, setDeviceCounts] = useState<Record<string, number> | null>(null);

  // The visible search is debounced; every keystroke used to issue a full read.
  const [appliedQuery, setAppliedQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setAppliedQuery(searchQuery.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useFilterPageReset(
    `${selectedBranchId}|${appliedQuery}|${selectedStatus}`,
    devicesPage,
    setDevicesPage
  );

  const safeDevicesPage = useServerPageClamp(devicesPage, devicesPageSize, devicesTotalItems, setDevicesPage);
  const devicesPageCount = Math.max(1, Math.ceil(devicesTotalItems / devicesPageSize));
  const devicesRangeStart = devicesTotalItems === 0 ? 0 : (safeDevicesPage - 1) * devicesPageSize + 1;
  const devicesRangeEnd = Math.min(safeDevicesPage * devicesPageSize, devicesTotalItems);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      setDevicesFetchLoading(true);
      try {
        const result = await api.getCustomerDevicePage(
          {
            branchId: selectedBranchId,
            query: appliedQuery || undefined,
            status: selectedStatus !== 'ALL' ? selectedStatus : undefined,
          },
          devicesPage,
          devicesPageSize
        );

        if (!cancelled) {
          setCustomerDevicesRows(Array.isArray(result?.data) ? result.data : []);
          setDevicesTotalItems(Number(result?.totalItems) || 0);
          setDevicesFetchError('');
        }
      } catch (err: any) {
        if (!cancelled) {
          // Keep the last successful rows, but say they may be stale.
          setDevicesFetchError(err?.message || 'The device register could not be read.');
        }
      } finally {
        if (!cancelled) setDevicesFetchLoading(false);
      }
    };

    load();
    return () => {
      cancelled = true;
    };
  }, [selectedBranchId, appliedQuery, selectedStatus, devicesPage, devicesPageSize, sseRefreshKey, devicesRetryKey]);

  useEffect(() => {
    let cancelled = false;
    api.getCustomerDeviceOverview({
        branchId: selectedBranchId,
        query: appliedQuery || undefined,
      })
      .then((overview) => {
        if (cancelled) return;
        setDeviceTotal(Number(overview?.total) || 0);
        setDeviceCounts(overview?.counts || {});
      })
      .catch(() => {
        if (cancelled) return;
        setDeviceTotal(null);
        setDeviceCounts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedBranchId, appliedQuery, sseRefreshKey, devicesRetryKey]);

  // Device Exchange Modal State
  const [isExchangeModalOpen, setIsExchangeModalOpen] = useState(false);
  const [selectedDeviceForExchange, setSelectedDeviceForExchange] = useState<CustomerDeviceRecord | null>(null);
  const [exchangeReason, setExchangeReason] = useState<string>('Defective / Hardware Fault (No Power / Optical Loss)');
  const [oldDeviceAction, setOldDeviceAction] = useState<'DAMAGE' | 'RESTOCK' | 'DISPOSED'>('DAMAGE');
  const [exchangeProductName, setExchangeProductName] = useState<string>('');
  const [exchangeNewSerial, setExchangeNewSerial] = useState<string>('');
  const [exchangeNewPon, setExchangeNewPon] = useState<string>('');
  const [exchangeNewMac, setExchangeNewMac] = useState<string>('');
  const [exchangeNotes, setExchangeNotes] = useState<string>('');
  const [isSubmittingExchange, setIsSubmittingExchange] = useState<boolean>(false);

  /**
   * IN_STOCK register rows for the branch a form acts on. Both modals used to
   * ask for a typed Device + PON (+MAC) pair; now the device serial is the only
   * key and this register supplies PON/MAC/product (serial-input plan, Slice D).
   */
  const [branchSerialRegister, setBranchSerialRegister] = useState<SerialLog[]>([]);

  const handleOpenExchangeModal = (record: CustomerDeviceRecord) => {
    setSelectedDeviceForExchange(record);
    setExchangeProductName(record.productName);
    // Empty, NOT pre-filled: the replacement unit's identity has to be typed or
    // scanned off the physical device. Pre-filling a random serial fabricated
    // register rows for serials the business never received, and the pasted
    // constant MAC (00:1A:2B:3C:4D:5E) collided with the previous exchange's row
    // on the unique MAC index — the second exchange from this form died with a
    // 500. MAC stays optional; serial and PON are required and validated.
    setExchangeNewSerial('');
    setExchangeNewPon('');
    setExchangeNewMac('');
    setExchangeReason('Defective / Hardware Fault (No Power / Optical Loss)');
    setOldDeviceAction('DAMAGE');
    setExchangeNotes('');
    setIsExchangeModalOpen(true);
  };

  const handlePerformExchange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDeviceForExchange) return;
    if (!exchangeNewSerial.trim()) {
      alertDialog('Scan or type the new device serial number (SN).');
      return;
    }
    // The replacement's PON/MAC come from the register row, not the operator.
    const exchangeSerial = exchangeNewSerial.trim();
    const exchangeBranchId = selectedDeviceForExchange.branchId;
    const exchangeBranchName =
      branches.find((b) => b.id === exchangeBranchId)?.name || exchangeBranchId || 'this branch';
    // The cached register only holds this branch's IN_STOCK units, so a miss
    // does NOT mean the serial is unknown. Ask the server before refusing, so
    // the operator is told the unit's real state (assigned? damaged? other
    // branch?) instead of a blanket "must be IN_STOCK".
    let replacementRow: any = findRegisterRow(branchSerialRegister, exchangeSerial) || null;
    if (!replacementRow) {
      try {
        replacementRow = await api.lookupExchangeSerial(exchangeSerial, exchangeBranchId);
      } catch (err) {
        // Only a 404 says the register has no such unit. Anything else means we
        // could not consult it, so refusing with "not in the register" would be
        // a guess — stop and let the operator retry (DF-15).
        if (!isSerialLookupNotFound(err)) {
          alertDialog(SERIAL_LOOKUP_FAILED_MESSAGE);
          return;
        }
        replacementRow = null;
      }
    }
    const usable =
      Boolean(replacementRow) &&
      String(replacementRow?.status || '').toUpperCase() === 'IN_STOCK' &&
      (!exchangeBranchId || !replacementRow?.branchId || String(replacementRow.branchId) === String(exchangeBranchId));
    if (!usable) {
      const refusal = describeReplacementRefusal({
        serial: exchangeSerial,
        row: replacementRow,
        branchId: exchangeBranchId,
        branchName: exchangeBranchName,
      });
      // Never reaches the server otherwise — report the attempt so repeated
      // claims on one unit are visible beyond this operator's screen.
      void api.reportExchangeRefusal({ serial: exchangeSerial, reason: refusal, branchId: exchangeBranchId }).catch(() => {});
      alertDialog(refusal);
      return;
    }
    const resolvedExchangePon = String(replacementRow.ponSerial ?? exchangeNewPon ?? '').trim();
    const resolvedExchangeMac = normalizeMacAddress(replacementRow.macAddress ?? exchangeNewMac);

    setIsSubmittingExchange(true);
    try {
      await api.exchangeCustomerDevice({
        oldDeviceId: selectedDeviceForExchange.id,
        exchangeReason,
        oldDeviceAction,
        newProductName: exchangeProductName || selectedDeviceForExchange.productName,
        newDeviceSerial: exchangeSerial,
        newPonSerial: resolvedExchangePon,
        newMacAddress: resolvedExchangeMac || undefined,
        notes: exchangeNotes.trim() || undefined,
        branchId: selectedDeviceForExchange.branchId,
      }, { silentErrorToast: true });

      const customerName = selectedDeviceForExchange.customerName;
      const serial = exchangeSerial;
      setIsExchangeModalOpen(false);
      setSelectedDeviceForExchange(null);

      if (onExchangeSuccess) {
        await onExchangeSuccess();
      }
      setToastMessage(`✓ Device successfully exchanged for ${customerName}! New Serial: ${serial}`);
      setTimeout(() => setToastMessage(null), 5000);
    } catch (err: any) {
      alertDialog(err?.message || 'Failed to perform device exchange.');
    } finally {
      setIsSubmittingExchange(false);
    }
  };

  const handleStatusChangeAttempt = async (
    rec: CustomerDeviceRecord,
    newSt: CustomerDeviceRecord['status']
  ) => {
    if (rec.status === newSt) return;

    const isDisconnect = newSt === 'ROUTER_COLLECTED';
    const targetSt = isDisconnect ? 'ROUTER_COLLECTED' : newSt;

    const requiresApproval = ['ROUTER_COLLECTED', 'REFUND', 'IN_STOCK'].includes(
      newSt
    );
    const isBranchStaff =
      currentUser?.role === 'BRANCH_MANAGER' || currentUser?.role === 'FRONT_DESK';

    // Disconnect requests MUST always go through approval workflow to be set to Router Collected
    if (isDisconnect || (requiresApproval && isBranchStaff)) {
      setApprovalTarget({ record: rec, targetStatus: targetSt });
      setApprovalReason('');
      setApprovalRestock(isDisconnect || newSt === 'REFUND' || newSt === 'IN_STOCK');
    } else {
      await onUpdateStatus(rec.id, newSt);
      setToastMessage(`Device status updated to ${newSt}.`);
      setTimeout(() => setToastMessage(null), 4000);
    }
  };

  // Lookup helper for pending disconnect approval requests
  const getPendingDisconnectRequest = (rec: CustomerDeviceRecord): ApprovalRequest | undefined => {
    return (approvalRequests || []).find(
      (req) =>
        req.status === 'PENDING' &&
        (req.targetId === rec.id || req.deviceSerial === rec.deviceSerial) &&
        req.requestedStatus === 'ROUTER_COLLECTED'
    );
  };

  const handleCancelDisconnectRequest = (request: ApprovalRequest, record: CustomerDeviceRecord) => {
    setConfirmCancelTarget({ request, record });
  };

  const handleConfirmCancelApproval = async () => {
    if (!confirmCancelTarget) return;
    const { request, record } = confirmCancelTarget;
    setCancellingRequestId(request.id);
    try {
      if (onCancelApproval) {
        await onCancelApproval(request.id);
      } else {
        await api.cancelApprovalRequest(request.id, currentUser);
      }
      setToastMessage(`✓ Disconnect request #${request.requestNumber} for ${record.customerName} has been cancelled.`);
      setConfirmCancelTarget(null);
      setTimeout(() => setToastMessage(null), 5000);
    } catch (err: any) {
      alertDialog(err?.message || 'Failed to cancel approval request.');
    } finally {
      setCancellingRequestId(null);
    }
  };

  const handleConfirmSubmitApproval = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!approvalTarget) return;
    if (!approvalReason.trim()) {
      alertDialog('Please provide a justification / reason for this status change request.');
      return;
    }

    setIsSubmittingApproval(true);
    try {
      const branchName =
        branches.find((b) => b.id === approvalTarget.record.branchId)?.name || 'Branch Office';
      const reqData = {
        type: 'CUSTOMER_DEVICE_STATUS',
        targetId: approvalTarget.record.id,
        customerName: approvalTarget.record.customerName,
        customerCode: approvalTarget.record.customerCode,
        deviceSerial: approvalTarget.record.deviceSerial,
        ponSerial: approvalTarget.record.ponSerial,
        productName: approvalTarget.record.productName,
        currentStatus: approvalTarget.record.status,
        requestedStatus: approvalTarget.targetStatus,
        requestedByRole: currentUser?.role || 'FRONT_DESK',
        requestedByEmail: currentUser?.email || 'staff@example.com',
        requestedByName: currentUser?.name || 'Branch Staff',
        branchId: approvalTarget.record.branchId,
        branchName,
        reason: approvalReason.trim(),
        restockQtyOnApproval: approvalRestock,
      };

      if (onRequestApproval) {
        await onRequestApproval(reqData);
      } else {
        await api.createApprovalRequest(reqData);
      }

      setToastMessage(
        `Approval request submitted successfully! Request pending Inventory Manager / Super Admin authorization.`
      );
      setApprovalTarget(null);
      setTimeout(() => setToastMessage(null), 5000);
    } catch (err: any) {
      alertDialog(`Failed to submit approval request: ${err.message}`);
    } finally {
      setIsSubmittingApproval(false);
    }
  };

  // Modal Form State
  const [assignType, setAssignType] = useState<'RENTAL' | 'SOLD'>('RENTAL');
  const [customerName, setCustomerName] = useState('');
  const [customerCode, setCustomerCode] = useState(`CUST-${Math.floor(1000 + Math.random() * 9000)}`);
  const [contactPhone, setContactPhone] = useState('+977-98');
  const [installationAddress, setInstallationAddress] = useState('');
  const [pickedCustomer, setPickedCustomer] = useState<{ id: string; label: string } | null>(null);
  const [branchId, setBranchId] = useState(
    selectedBranchId !== 'ALL' ? selectedBranchId : branches[0]?.id || ''
  );

  // Sync branchId when branches load or selectedBranchId changes
  useEffect(() => {
    const allowed = getAllowedBranches(currentUser, branches);
    if (allowed.length > 0) {
      if (selectedBranchId !== 'ALL' && allowed.some((b) => b.id === selectedBranchId)) {
        setBranchId(selectedBranchId);
      } else if (!allowed.some((b) => b.id === branchId)) {
        setBranchId(allowed[0].id);
      }
    }
  }, [selectedBranchId, branches, currentUser]);
  // IN_STOCK register rows for the branch a form acts on. Both modals used to
  // ask for a typed Device + PON (+MAC) pair; now the device serial is the only
  // key and this register supplies PON/MAC/product (serial-input plan, Slice D).
  const formRegisterBranchId =
    selectedBranchId !== 'ALL'
      ? selectedBranchId
      : isExchangeModalOpen
        ? selectedDeviceForExchange?.branchId || branchId
        : branchId;
  useEffect(() => {
    if (!isModalOpen && !isExchangeModalOpen) return;
    if (!formRegisterBranchId) return;
    let cancelled = false;
    api
      .getSerialLogs({ branchId: formRegisterBranchId, status: 'IN_STOCK' })
      .then((res) => {
        if (!cancelled) setBranchSerialRegister(Array.isArray(res) ? res : res.data || []);
      })
      .catch(() => {
        if (!cancelled) setBranchSerialRegister([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isModalOpen, isExchangeModalOpen, formRegisterBranchId]);

  const [productName, setProductName] = useState('ONU ROUTER 2.4G');
  const [deviceSerial, setDeviceSerial] = useState('');
  const [ponSerial, setPonSerial] = useState('');
  const [macAddress, setMacAddress] = useState('');
  const [issuedDateAD] = useState(
    new Date().toISOString().split('T')[0]
  );
  const [purchaseBillRef, setPurchaseBillRef] = useState('BILL-9021');
  const [notes] = useState('');

  // VOL-4b: KPIs come from the exact server counts, not from the page on screen.
  // The old cards counted the fetched rows (and the total came from the removed
  // bootstrap array), so paging or searching silently changed the "total".
  const rentalCount = (deviceCounts?.RENTAL || 0) + (deviceCounts?.ACTIVE || 0);
  const soldCount = deviceCounts?.SOLD || 0;
  const routerCollectedCount = deviceCounts?.ROUTER_COLLECTED || 0;

  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedText(text);
    setTimeout(() => setCopiedText(null), 2000);
  };

  // Refresh the register from the database after any device mutation (create,
  // status patch, approval-flow status) so a stale browser slice never survive.

  const handleExportCSV = async () => {
    // No `devicesTotalItems === 0` pre-check: that count belongs to the
    // DEBOUNCED query. Right after typing it still describes the previous
    // filter, so it could refuse an export for a term the server was never
    // asked about. The export reports an empty set below instead.
    setIsExporting(true);
    try {
      // VOL-4b: export the FILTERED set from the server, not the page on
      // screen — and read the search the operator has TYPED, not the term the
      // 250 ms pause last applied. Clicking Export right after typing used to
      // export the previous filter (the table preview stays debounced).
      const exported = await api.getCustomerDeviceExport({
        branchId: selectedBranchId,
        query: searchQuery.trim() || undefined,
        status: selectedStatus !== 'ALL' ? selectedStatus : undefined,
      });
      const exportRows = Array.isArray(exported?.data) ? exported.data : [];
      if (exportRows.length === 0) {
        alertDialog('No customer devices matched the current filters.');
        return;
      }
      if (exported.truncated) {
        alertDialog(
          'The export was capped at 20,000 rows. Narrow the branch, status or search filters before exporting the rest.'
        );
      }

    const branchName =
      selectedBranchId === 'ALL'
        ? 'All Branches (Consolidated)'
        : branches.find((b) => b.id === selectedBranchId)?.name || `Branch ${selectedBranchId}`;

    const columns = [
      {
        key: 'branchCode',
        label: 'Branch Code',
        formatter: (_: any, row: CustomerDeviceRecord) => branches.find((b) => b.id === row.branchId)?.code || row.branchId,
      },
      {
        key: 'branchName',
        label: 'Branch Location',
        formatter: (_: any, row: CustomerDeviceRecord) => branches.find((b) => b.id === row.branchId)?.name || row.branchId,
      },
      { key: 'productName', label: 'Product / Model Name' },
      { key: 'deviceSerial', label: 'Device Serial Number' },
      { key: 'ponSerial', label: 'PON Serial Number' },
      { key: 'macAddress', label: 'MAC Address', formatter: (val: string) => val || 'N/A' },
      { key: 'status', label: 'Status' },
      {
        key: 'issuedDateBS',
        label: 'Registered Date (BS)',
        formatter: (_: any, row: CustomerDeviceRecord) => formatBSDate(row.issuedDateAD || row.issuedDateBS),
      },
      { key: 'issuedDateAD', label: 'Registered Date (AD)' },
      { key: 'customerName', label: 'Customer / Holder Name' },
      { key: 'customerCode', label: 'Customer Code' },
      { key: 'contactPhone', label: 'Contact Phone' },
      { key: 'installationAddress', label: 'Installation Address' },
      { key: 'purchaseBillRef', label: 'Purchase Bill Ref', formatter: (val: string) => val || '-' },
      { key: 'notes', label: 'Notes', formatter: (val: string) => val || '-' },
    ];

    exportToCSV({
      filename: `Customer_Device_Serials_${selectedBranchId}`,
      reportTitle: `Customer Hardware Devices & Serial Numbers Lookup Report (${selectedStatus})`,
      branchName,
      generatedBy: currentUser?.name ? `${currentUser.name} (${currentUser.role})` : currentUser?.email || 'System User',
      data: exportRows,
      columns,
    });
    } catch (err: any) {
      alertDialog(err?.message || 'The device export could not be read from the server.');
    } finally {
      setIsExporting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customerName.trim() || !deviceSerial.trim()) {
      alertDialog('Please fill the customer name and the device serial number.');
      return;
    }
    // Device serial is the ONLY key: the register row supplies product, PON and
    // MAC, so a unit that is not really IN_STOCK at this branch cannot be
    // registered against a customer (serial-input plan, Slice D).
    const unit = findRegisterRow(branchSerialRegister, deviceSerial);
    if (!unit || String(unit.status || '') !== 'IN_STOCK') {
      alertDialog(
        `Device serial ${deviceSerial.trim().toUpperCase()} must be an IN_STOCK unit of ${branches.find((b) => b.id === branchId)?.name || branchId} in the serial register.`
      );
      return;
    }
    const resolvedDeviceSerial = String(unit.deviceSerial || deviceSerial).trim();
    const resolvedPon = String(unit.ponSerial ?? '').trim();
    const resolvedMac = normalizeMacAddress(unit.macAddress);
    const resolvedProductName = String(unit.productName || productName || 'ONU ROUTER 2.4G');

    const dateBSObj = convertADToBS(issuedDateAD);

    await onCreateCustomerDevice({
      customerId: `c-${Date.now()}`,
      customerName,
      customerCode,
      contactPhone,
      installationAddress,
      branchId,
      productName: resolvedProductName,
      deviceSerial: resolvedDeviceSerial,
      ponSerial: resolvedPon,
      macAddress: resolvedMac || undefined,
      status: assignType,
      issuedDateAD,
      issuedDateBS: dateBSObj.formattedBSShort,
      purchaseBillRef: purchaseBillRef.trim() || undefined,
      notes: notes.trim() || undefined,
    });

    setIsModalOpen(false);
  };

  return (
    <div className="space-y-3">
      {/* Top Header — shared PageHeader (single h2 per screen rule) */}
      <PageHeader
        title="Customer Hardware Directory & Serial Number Lookup"
        description="Lookup router, ONU, or set-top box devices by Device Serial, PON Serial, MAC address, or Customer name."
        icon={<Wifi className="h-5 w-5 text-blue-600 dark:text-blue-400 shrink-0" />}
        actions={
          <>
            {/* Exporting the last successful rows while the current read is
                failing would write a file as if it were this filter's answer. */}
            <button
              type="button"
              onClick={handleExportCSV}
              disabled={Boolean(devicesFetchError)}
              title={devicesFetchError ? 'Retry the device read before exporting' : undefined}
              className="flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold border transition-all cursor-pointer shadow-xs bg-white border-slate-300 text-slate-700 hover:bg-slate-200 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-700 dark:hover:text-white"
            >
              <Download className="h-4 w-4 text-blue-500 dark:text-blue-400" />
              <span>{isExporting ? 'Exporting…' : `Export CSV (${devicesTotalItems})`}</span>
            </button>

            {canManageCustomers && (
              <button
                type="button"
                onClick={() => {
                  setAssignType('RENTAL');
                  setCustomerCode(`CUST-${Math.floor(1000 + Math.random() * 9000)}`);
                  setPickedCustomer(null);
                  // Start empty: the assigned unit must be picked from the
                  // branch's IN_STOCK register, never generated.
                  setDeviceSerial('');
                  setPonSerial('');
                  setMacAddress('');
                  setIsModalOpen(true);
                }}
                className="flex items-center gap-2 rounded-xl bg-blue-600 hover:bg-blue-700 px-4 py-2.5 text-xs font-semibold text-white shadow-md shadow-blue-600/20 cursor-pointer transition-all shrink-0"
              >
                <Plus className="h-4 w-4" />
                <span>Assign Customer Device</span>
              </button>
            )}
          </>
        }
      />

      {/* A failed device read must not look like an empty register — or like
          real zeroes in the cards below. */}
      {devicesFetchError && (
        <LoadStateNotice
          subject="the device register"
          loading={devicesFetchLoading}
          error={devicesFetchError}
          hasCachedRows={customerDevicesRows.length > 0}
          onRetry={() => setDevicesRetryKey((k) => k + 1)}
        />
      )}

      {/* Overview figures — one inline bar. */}
      <KpiStrip
        items={[
          { label: 'Total Tracked Serials', value: deviceTotal === null ? '—' : `${deviceTotal} Devices` },
          {
            label: 'Rental Products (CPE)',
            value: deviceCounts === null ? '—' : `${rentalCount} Rental`,
            tone: 'text-sky-500 dark:text-sky-400',
          },
          {
            label: 'Sold Products (Customer)',
            value: deviceCounts === null ? '—' : `${soldCount} Sold`,
            tone: 'text-violet-500 dark:text-violet-400',
          },
          {
            label: 'Router Collected (Restocked)',
            value: deviceCounts === null ? '—' : `${routerCollectedCount} Collected`,
            tone: 'text-rose-500 dark:text-rose-400',
          },
        ]}
      />

      {/* Search & Filter Bar */}
      <div className={`p-3 rounded-2xl border shadow-xs flex flex-col md:flex-row md:items-center justify-start gap-3 bg-white border-slate-200 dark:bg-slate-900 dark:border-slate-800`}>
 <div className="relative w-full md:w-80 lg:w-96 shrink-0">
          <Search className={`absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-blue-500 dark:text-blue-400`} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="🔍 Instant Lookup by Device Serial (e.g. SN-ONU24G-881923), PON Serial, MAC, Customer, Phone..."
            className={`w-full pl-10 pr-4 py-2.5 text-xs font-medium border rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 bg-slate-50 border-slate-200 text-slate-900 placeholder-slate-400 dark:bg-slate-800 dark:border-slate-700 dark:text-white dark:placeholder-slate-500`}
          />
        </div>

        <div className="flex items-center gap-3">
          <span className={`text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400`}>
            Status:
          </span>
          <select
            value={selectedStatus}
            onChange={(e) => setSelectedStatus(e.target.value)}
            className={`rounded-xl border px-3 py-2 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white border-slate-200 text-slate-700 dark:bg-slate-800 dark:border-slate-700 dark:text-white`}
          >
            <option value="ALL" className="bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100">All Statuses</option>
            <option value="RENTAL" className="bg-white text-slate-900 dark:bg-slate-800 dark:text-blue-400">RENTAL (Rental Product)</option>
            <option value="SOLD" className="bg-white text-slate-900 dark:bg-slate-800 dark:text-purple-400">SOLD (Sold Product)</option>
            <option value="ROUTER_COLLECTED" className="bg-white text-slate-900 dark:bg-slate-800 dark:text-rose-400">ROUTER COLLECTED (Disconnected)</option>
            <option value="EXCHANGED" className="bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-400">EXCHANGED</option>
          </select>
        </div>
      </div>

      {/* Customer & Serial Number Table */}
      <div className={`rounded-2xl border shadow-xs overflow-hidden bg-white border-slate-200 dark:bg-slate-900 dark:border-slate-800`}>
        <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`font-bold text-[10px] tracking-wider border-b bg-slate-50 text-slate-600 border-slate-200 dark:bg-slate-800/80 dark:text-slate-400 dark:border-slate-800`}>
              <tr>
                <th className="px-2.5 py-1.5 break-words">Customer & Account</th>
                <th className="px-2.5 py-1.5 break-words">Branch & Address</th>
                <th className="px-2.5 py-1.5 break-words">Hardware Item</th>
                <th className="px-2.5 py-1.5 break-words">Device Serial #</th>
                <th className="px-2.5 py-1.5 break-words">PON Serial #</th>
                <th className="px-2.5 py-1.5 break-words">Issued Date</th>
                <th className="px-2.5 py-1.5 text-center break-words">Warranty Status</th>
                <th className="px-2.5 py-1.5 text-center break-words">Device Status & Stock Sync</th>
                <th className="px-2.5 py-1.5 text-center break-words">Action</th>
              </tr>
            </thead>
            <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
              {devicesTotalItems === 0 ? (
                <tr>
                  <td colSpan={9} className="p-8 text-center text-slate-500 dark:text-slate-400 text-xs break-words">
                    {devicesFetchError
                      ? 'The device register could not be loaded — use Retry above.'
                      : 'No matching customer devices found. Use the search bar above to query Device Serial or PON Serial numbers.'}
                  </td>
                </tr>
              ) : (
                customerDevicesRows.map((rec) => {
                  const branch = branches.find((b) => b.id === rec.branchId);
                  // WTY-5: the stored customer promise, never issued date + 12.
                  const sellerWarrantyEnd = rec.sellerWarrantyEndDateAD || null;
                  const sellerWarrantyState = rec.sellerWarrantyState || null;
                  const sellerWarrantyLabel = sellerWarrantyEnd
                    ? warrantyStatusLabel(sellerWarrantyEnd)
                    : 'No warranty';
                  const pendingDisconnect = getPendingDisconnectRequest(rec);
                  return (
                    <tr key={rec.id} className={`transition-colors hover:bg-blue-50/40 text-slate-800 dark:hover:bg-slate-800/50 dark:text-slate-200`}>
                      <td className="p-2.5">
                        <div className={`font-bold text-sm break-words leading-snug text-slate-900 dark:text-white`}>
                          {rec.customerName}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 flex items-center gap-2 mt-0.5 break-words">
                          <span className="text-blue-600 dark:text-blue-400 font-semibold">{rec.customerCode}</span>
                          <span className="flex items-center gap-1 text-slate-600 dark:text-slate-400">
                            <Phone className="h-3 w-3 shrink-0" /> {rec.contactPhone}
                          </span>
                        </div>
                      </td>

                      <td className="p-2.5">
                        <div className={`font-bold text-xs break-words text-slate-800 dark:text-slate-200`}>
                          {branch?.name || rec.branchId}
                        </div>
                        <div className="text-slate-500 dark:text-slate-400 text-[11px] flex items-center gap-1 mt-0.5 break-words">
                          <MapPin className="h-3 w-3 text-slate-400 shrink-0" />
                          <span>{rec.installationAddress}</span>
                        </div>
                      </td>

                      <td className="p-2.5">
                        <span className={`font-bold px-2 py-1 rounded-lg text-xs inline-block break-words border bg-slate-100 text-slate-900 border-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700`}>
                          {rec.productName}
                        </span>
                        {rec.purchaseBillRef && (
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono mt-1 break-words">
                            Bill Ref: <strong className="text-slate-700 dark:text-slate-300">{rec.purchaseBillRef}</strong>
                          </div>
                        )}
                      </td>

                      {/* Device Serial Number */}
                      <td className="p-2.5">
                        <div className={`flex items-center gap-1.5 border rounded-lg px-2.5 py-1 w-fit bg-blue-50 border-blue-200 dark:bg-blue-950/60 dark:border-blue-800`}>
                          <Barcode className={`h-3.5 w-3.5 shrink-0 text-blue-500 dark:text-blue-400`} />
                          <span className={`font-mono font-extrabold text-xs select-all break-all text-blue-900 dark:text-blue-300`}>
                            {rec.deviceSerial}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopy(rec.deviceSerial)}
                            title="Copy Device Serial"
                            className={`p-0.5 text-blue-500 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 dark:hover:text-blue-300 cursor-pointer ml-1 shrink-0`}
                          >
                            {copiedText === rec.deviceSerial ? (
                              <Check className={`h-3 w-3 text-emerald-500 dark:text-emerald-400`} />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                        {rec.macAddress && (
                          <div className="text-[10px] text-slate-400 font-mono mt-0.5 break-all">
                            MAC: {rec.macAddress}
                          </div>
                        )}
                      </td>

                      {/* PON Serial Number */}
                      <td className="p-2.5">
                        <div className={`flex items-center gap-1.5 border rounded-lg px-2.5 py-1 w-fit bg-indigo-50 border-indigo-200 dark:bg-indigo-950/60 dark:border-indigo-800`}>
                          <Wifi className={`h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400`} />
                          <span className={`font-mono font-extrabold text-xs select-all break-all text-indigo-900 dark:text-indigo-300`}>
                            {rec.ponSerial}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopy(rec.ponSerial)}
                            title="Copy PON Serial"
                            className={`p-0.5 text-indigo-500 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300 cursor-pointer ml-1 shrink-0`}
                          >
                            {copiedText === rec.ponSerial ? (
                              <Check className={`h-3 w-3 text-emerald-500 dark:text-emerald-400`} />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                      </td>

                      <td className="p-2.5 font-mono text-[11px] text-slate-500 dark:text-slate-400 break-words">
                        {formatDualDate(rec.issuedDateAD, dateMode)}
                      </td>

                      {/* Warranty Status Column */}
                      <td className="p-2.5 text-center">
                        <div className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-bold uppercase border whitespace-normal break-words max-w-[130px] text-center justify-center ${
                          sellerWarrantyState === 'VALID'
                            ? 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                            : sellerWarrantyState === 'EXPIRING_SOON'
                            ? 'bg-amber-50 dark:bg-amber-950/80 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                            : sellerWarrantyState === 'EXPIRED'
                            ? 'bg-rose-50 dark:bg-rose-950/80 text-rose-700 dark:text-rose-300 border-rose-300 dark:border-rose-800'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                        }`}>
                          {sellerWarrantyState === 'VALID' && <ShieldCheck className="h-3 w-3 text-emerald-600 dark:text-emerald-400 shrink-0" />}
                          {sellerWarrantyState === 'EXPIRING_SOON' && <Clock className="h-3 w-3 text-amber-600 dark:text-amber-400 shrink-0" />}
                          {sellerWarrantyState === 'EXPIRED' && <ShieldAlert className="h-3 w-3 text-rose-600 dark:text-rose-400 shrink-0" />}
                          <span>{sellerWarrantyLabel}</span>
                          {sellerWarrantyEnd && (
                            <span className="font-mono font-semibold normal-case opacity-80">{sellerWarrantyEnd}</span>
                          )}
                        </div>
                      </td>

                      {/* Device Status & Disconnect Date */}
                      <td className="p-2.5 text-center">
                        <div className="flex flex-col items-center gap-1">
                          <span
                            className={`px-2.5 py-1 text-[10px] font-extrabold uppercase rounded-xl border shadow-2xs ${
                              rec.status === 'ACTIVE' || rec.status === 'RENTAL'
                                ? 'bg-blue-100 dark:bg-blue-950/80 text-blue-800 dark:text-blue-300 border-blue-300 dark:border-blue-800'
                                : rec.status === 'SOLD'
                                ? 'bg-purple-100 dark:bg-purple-950/80 text-purple-800 dark:text-purple-300 border-purple-300 dark:border-purple-800'
                                : rec.status === 'ROUTER_COLLECTED'
                                ? 'bg-rose-100 dark:bg-rose-950/80 text-rose-800 dark:text-rose-300 border-rose-300 dark:border-rose-800'
                                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                            }`}
                          >
                            {rec.status === 'ACTIVE' || rec.status === 'RENTAL' 
                              ? '🔵 Rental (CPE Asset)' 
                              : rec.status === 'SOLD' 
                              ? '🛍️ Sold (Customer Owned)' 
                              : rec.status === 'ROUTER_COLLECTED'
                              ? '📦 Router Collected' 
                              : rec.status === 'EXCHANGED' 
                              ? '🔄 Exchanged' 
                              : rec.status}
                          </span>

                          {pendingDisconnect && (
                            <div className="inline-flex flex-col items-center gap-0.5">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-100 dark:bg-amber-950/90 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-700 animate-pulse">
                                <Clock className="h-2.5 w-2.5 shrink-0" />
                                <span>Disconnect Pending</span>
                              </span>
                              <span className="text-[10px] font-mono font-bold text-amber-600 dark:text-amber-400">
                                {pendingDisconnect.requestNumber}
                              </span>
                            </div>
                          )}

                          {rec.status === 'ROUTER_COLLECTED' && (
                            <div className="text-[10px] font-mono text-rose-700 dark:text-rose-400 font-semibold mt-0.5 whitespace-nowrap">
                              Disc: {rec.disconnectedDateAD || 'Collected'} {rec.disconnectedDateBS ? `(${rec.disconnectedDateBS})` : ''}
                            </div>
                          )}
                        </div>
                      </td>

                      <td className="p-2.5 text-center">
                        <div className="flex items-center justify-center gap-1.5 flex-wrap min-w-[140px]">
                          <button
                            onClick={() => setViewingRecord(rec)}
                            className={`px-2.5 py-1 text-[11px] font-bold rounded-lg border cursor-pointer text-blue-600 border-blue-200 hover:bg-blue-100 dark:text-blue-400 dark:border-blue-800 dark:hover:bg-blue-950/50`}
                          >
                            Details
                          </button>

                          {(rec.status === 'ACTIVE' || rec.status === 'RENTAL' || rec.status === 'SOLD') && (
                            <button
                              onClick={() => handleOpenExchangeModal(rec)}
                              title="Perform Hardware Warranty Exchange for this device"
                              className="px-2.5 py-1 text-[11px] font-bold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white shadow-xs cursor-pointer flex items-center gap-1"
                            >
                              <RefreshCw className="h-3 w-3" />
                              <span>Exchange</span>
                            </button>
                          )}

                          {(rec.status === 'ACTIVE' || rec.status === 'RENTAL') && (
                            pendingDisconnect ? (
                              <button
                                onClick={() => handleCancelDisconnectRequest(pendingDisconnect, rec)}
                                disabled={cancellingRequestId === pendingDisconnect.id}
                                title={`Cancel pending disconnect approval request #${pendingDisconnect.requestNumber}`}
                                className="flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold rounded-lg bg-amber-500 hover:bg-amber-600 active:bg-amber-700 text-white shadow-xs border border-amber-600/30 cursor-pointer disabled:opacity-50 transition-all"
                              >
                                <XCircle className="h-3.5 w-3.5 shrink-0" />
                                <span>{cancellingRequestId === pendingDisconnect.id ? 'Cancelling...' : 'Cancel Request'}</span>
                              </button>
                            ) : (
                              <button
                                onClick={() => handleStatusChangeAttempt(rec, 'ROUTER_COLLECTED')}
                                title="Request Disconnect: Send for approval to set status to Router Collected and add stock to branch inventory"
                                className="flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold rounded-lg bg-rose-600 hover:bg-rose-500 text-white shadow-xs cursor-pointer"
                              >
                                <Lock className="h-3 w-3" />
                                <span>Disconnect Request</span>
                              </button>
                            )
                          )}

                          {rec.status === 'ROUTER_COLLECTED' && (
                            <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/50 px-2 py-0.5 rounded-md border border-emerald-200 dark:border-emerald-800">
                              ✓ Collected & Restocked
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <TablePagination
          page={safeDevicesPage}
          pageCount={devicesPageCount}
          totalItems={devicesTotalItems}
          rangeStart={devicesRangeStart}
          rangeEnd={devicesRangeEnd}
          pageSize={devicesPageSize}
          onPageChange={setDevicesPage}
          onPageSizeChange={setDevicesPageSize}
          className="mt-1"
        />
      </div>

      {/* Customer Record Detail Modal */}
      {viewingRecord && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
          <div className={`w-full max-w-xl rounded-2xl shadow-2xl border overflow-hidden bg-white border-slate-200 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-white`}>
            <div className={`flex items-center justify-between border-b p-4 border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/80`}>
              <h3 className={`font-bold text-sm flex items-center gap-2 text-slate-900 dark:text-white`}>
                <Wifi className={`h-4 w-4 text-blue-500 dark:text-blue-400`} />
                <span>Customer Hardware Deployment Details</span>
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setViewingRecord(null)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className={`p-4 rounded-xl border flex justify-between items-center bg-slate-50 border-slate-200 dark:bg-slate-800/80 dark:border-slate-700`}>
                <div>
                  <div className={`text-base font-extrabold text-slate-900 dark:text-white`}>
                    {viewingRecord.customerName}
                  </div>
                  <div className={`text-xs text-blue-500 dark:text-blue-400 dark:text-blue-400 font-mono font-bold mt-0.5`}>
                    Account: {viewingRecord.customerCode} | Phone: {viewingRecord.contactPhone}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 flex items-center gap-1">
                    <MapPin className="h-3.5 w-3.5 text-slate-400" />
                    <span>{viewingRecord.installationAddress}</span>
                  </div>
                </div>

                <span className={`px-3 py-1 rounded-full text-xs font-bold uppercase ${
                  viewingRecord.status === 'ACTIVE' || viewingRecord.status === 'RENTAL'
                    ? 'bg-blue-100 dark:bg-blue-950 text-blue-800 dark:text-blue-300'
                    : viewingRecord.status === 'SOLD'
                    ? 'bg-purple-100 dark:bg-purple-950 text-purple-800 dark:text-purple-300'
                    : viewingRecord.status === 'ROUTER_COLLECTED'
                    ? 'bg-rose-100 dark:bg-rose-950 text-rose-800 dark:text-rose-300'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-300'
                }`}>
                  {viewingRecord.status === 'ACTIVE' || viewingRecord.status === 'RENTAL' ? 'Rental (CPE Asset)' : viewingRecord.status === 'SOLD' ? 'Sold (Customer Owned)' : viewingRecord.status === 'ROUTER_COLLECTED' ? 'Router Collected' : viewingRecord.status}
                </span>
              </div>

              {/* Pending Disconnect Approval Notice if applicable */}
              {(() => {
                const viewingPending = getPendingDisconnectRequest(viewingRecord);
                if (!viewingPending) return null;
                return (
                  <div className="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700 flex items-center justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <div className="p-1.5 rounded-lg bg-amber-200 dark:bg-amber-900 text-amber-800 dark:text-amber-200 shrink-0 mt-0.5">
                        <Clock className="h-4 w-4 animate-spin" />
                      </div>
                      <div>
                        <div className="font-extrabold text-amber-900 dark:text-amber-200 text-xs">
                          Disconnect Approval Request Pending ({viewingPending.requestNumber})
                        </div>
                        <div className="text-[11px] text-amber-800 dark:text-amber-300 mt-0.5">
                          <strong>Requested by:</strong> {viewingPending.requestedByName} ({viewingPending.requestedByRole})<br />
                          <strong>Reason:</strong> {viewingPending.reason}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const req = viewingPending;
                        const rec = viewingRecord;
                        setViewingRecord(null);
                        handleCancelDisconnectRequest(req, rec);
                      }}
                      className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs flex items-center gap-1 shadow-xs cursor-pointer shrink-0"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      <span>Cancel Request</span>
                    </button>
                  </div>
                );
              })()}

              {/* Serials Card */}
              <div className="grid grid-cols-2 gap-3">
                <div className={`p-3.5 rounded-xl border bg-blue-50/80 border-blue-200 dark:bg-blue-950/40 dark:border-blue-800/80`}>
                  <span className={`text-[10px] font-bold uppercase tracking-wider block text-blue-700 dark:text-blue-300`}>
                    Device Serial Number
                  </span>
                  <div className={`text-sm font-mono font-extrabold mt-1 select-all text-blue-900 dark:text-blue-200`}>
                    {viewingRecord.deviceSerial}
                  </div>
                  <div className={`text-[10px] text-blue-500 dark:text-blue-400 mt-0.5`}>Physical Barcode Label</div>
                </div>

                <div className={`p-3.5 rounded-xl border bg-indigo-50/80 border-indigo-200 dark:bg-indigo-950/40 dark:border-indigo-800/80`}>
                  <span className={`text-[10px] font-bold uppercase tracking-wider block text-indigo-700 dark:text-indigo-300`}>
                    PON Serial Number
                  </span>
                  <div className={`text-sm font-mono font-extrabold mt-1 select-all text-indigo-900 dark:text-indigo-200`}>
                    {viewingRecord.ponSerial}
                  </div>
                  <div className={`text-[10px] text-indigo-500 dark:text-indigo-400 mt-0.5`}>Optical Line Terminal ID</div>
                </div>
              </div>

              <div className={`p-3.5 rounded-xl border space-y-2 bg-slate-50 border-slate-200 dark:bg-slate-800/60 dark:border-slate-700`}>
                <div className="flex justify-between text-slate-500 dark:text-slate-400">
                  <span>Device Hardware Model:</span>
                  <span className={`font-bold text-slate-900 dark:text-white`}>{viewingRecord.productName}</span>
                </div>
                {viewingRecord.macAddress && (
                  <div className="flex justify-between text-slate-500 dark:text-slate-400">
                    <span>MAC Address:</span>
                    <span className={`font-mono font-bold text-slate-900 dark:text-white`}>{viewingRecord.macAddress}</span>
                  </div>
                )}
                <div className="flex justify-between text-slate-500 dark:text-slate-400">
                  <span>Assigned Branch:</span>
                  <span className={`font-bold text-slate-900 dark:text-white`}>{branches.find(b => b.id === viewingRecord.branchId)?.name || viewingRecord.branchId}</span>
                </div>
                <div className="flex justify-between text-slate-500 dark:text-slate-400">
                  <span>Issued Date:</span>
                  <span className="font-mono font-bold">{viewingRecord.issuedDateAD} ({viewingRecord.issuedDateBS})</span>
                </div>
                {(viewingRecord.status === 'ROUTER_COLLECTED' || viewingRecord.disconnectedDateAD) && (
                  <div className="flex justify-between text-rose-600 dark:text-rose-400 font-semibold p-2 rounded-lg bg-rose-50/80 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800">
                    <span>Disconnected Date:</span>
                    <span className="font-mono font-extrabold text-rose-700 dark:text-rose-300">
                      {viewingRecord.disconnectedDateAD || 'Collected'} {viewingRecord.disconnectedDateBS ? `(${viewingRecord.disconnectedDateBS})` : ''}
                    </span>
                  </div>
                )}
                {viewingRecord.purchaseBillRef && (
                  <div className="flex justify-between text-slate-500 dark:text-slate-400">
                    <span>Origin Purchase Bill #:</span>
                    <span className={`font-mono font-bold text-blue-500 dark:text-blue-400`}>{viewingRecord.purchaseBillRef}</span>
                  </div>
                )}
              </div>

              {viewingRecord.notes && (
                <div className={`p-3 rounded-xl border text-xs bg-amber-50/60 border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200`}>
                  <strong className="block font-bold mb-0.5">Technical Notes:</strong>
                  {viewingRecord.notes}
                </div>
              )}

              <div className="pt-2 flex justify-end gap-2">
                {(viewingRecord.status === 'ACTIVE' || viewingRecord.status === 'RENTAL' || viewingRecord.status === 'SOLD') && (
                  <button
                    type="button"
                    onClick={() => {
                      const rec = viewingRecord;
                      setViewingRecord(null);
                      handleOpenExchangeModal(rec);
                    }}
                    className="rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow-xs"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>Exchange Device</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setViewingRecord(null)}
                  className="rounded-xl bg-blue-600 text-white px-5 py-2 text-xs font-bold hover:bg-blue-700 cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Assign Customer Device Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 overflow-y-auto">
          <div className={`w-full max-w-lg rounded-2xl shadow-2xl border overflow-hidden my-8 bg-white border-slate-200 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-white`}>
            <div className={`flex items-center justify-between border-b p-4 border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/90`}>
              <h3 className={`font-bold text-sm flex items-center gap-2 text-slate-900 dark:text-white`}>
                <Wifi className={`h-4 w-4 text-blue-500 dark:text-blue-400`} />
                <span>Assign Customer Device (Device & PON Serial Entry)</span>
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setIsModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
              {/* Product Classification / Ownership Selection */}
              <div>
                <label className={`block text-[11px] font-bold uppercase tracking-wider mb-1.5 text-slate-700 dark:text-slate-300`}>
                  Device Assignment Type & Ownership *
                </label>
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setAssignType('RENTAL')}
                    className={`p-2.5 rounded-xl border text-left flex items-start gap-2 cursor-pointer transition-all ${
                    assignType === 'RENTAL'
                      ? 'border-blue-500 bg-blue-50/80 dark:bg-blue-950/60 ring-2 ring-blue-500/20'
                      : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-400'
                  }`}
                  >
                    <div className={`mt-0.5 h-3.5 w-3.5 rounded-full border flex items-center justify-center ${
                      assignType === 'RENTAL' ? 'border-blue-600 bg-blue-600' : 'border-slate-400'
                    }`}>
                      {assignType === 'RENTAL' && <div className="h-1.5 w-1.5 rounded-full bg-white" />}
                    </div>
                    <div>
                      <div className={`font-bold text-xs ${assignType === 'RENTAL' ? 'text-blue-900 dark:text-blue-200' : 'text-slate-700 dark:text-slate-300'}`}>
                        Rental Product (CPE Asset)
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5 leading-tight">
                        Company-owned asset. Subject to disconnect approval & router return.
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setAssignType('SOLD')}
                    className={`p-2.5 rounded-xl border text-left flex items-start gap-2 cursor-pointer transition-all ${
                    assignType === 'SOLD'
                      ? 'border-purple-500 bg-purple-50/80 dark:bg-purple-950/60 ring-2 ring-purple-500/20'
                      : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-400'
                  }`}
                  >
                    <div className={`mt-0.5 h-3.5 w-3.5 rounded-full border flex items-center justify-center ${
                      assignType === 'SOLD' ? 'border-purple-600 bg-purple-600' : 'border-slate-400'
                    }`}>
                      {assignType === 'SOLD' && <div className="h-1.5 w-1.5 rounded-full bg-white" />}
                    </div>
                    <div>
                      <div className={`font-bold text-xs ${assignType === 'SOLD' ? 'text-purple-900 dark:text-purple-200' : 'text-slate-700 dark:text-slate-300'}`}>
                        Sold Product (Customer Owned)
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5 leading-tight">
                        Customer owns device. No return required upon service disconnection.
                      </div>
                    </div>
                  </button>
                </div>
              </div>

              {/* Optional Auto-fill from Customer Master Directory */}
              <div className={`p-3 rounded-xl border bg-indigo-50/80 border-indigo-200 dark:bg-indigo-950/50 dark:border-indigo-800`}>
                <label className={`block text-[11px] font-bold uppercase tracking-wider mb-1 flex items-center justify-between text-indigo-900 dark:text-indigo-300`}>
                  <span className="flex items-center gap-1">
                    <UserCheck className={`h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400`} />
                    Auto-fill from Customer Master Directory
                  </span>
                  {onNavigateToMaster && (
                    <button
                      type="button"
                      onClick={onNavigateToMaster}
                      className={`text-[10px] text-indigo-500 dark:text-indigo-400 hover:underline flex items-center gap-0.5 cursor-pointer font-semibold`}
                    >
                      Master Directory <ExternalLink className="h-2.5 w-2.5" />
                    </button>
                  )}
                </label>
                <CustomerPicker
                  value={pickedCustomer}
                  onSelect={(customer) => {
                    if (!customer) {
                      setPickedCustomer(null);
                      return;
                    }
                    setPickedCustomer({
                      id: customer.id,
                      label: `${customer.customerName} (${customer.customerId || customer.id})`,
                    });
                    setCustomerName(customer.customerName);
                    setCustomerCode(customer.customerId || customer.id);
                    setContactPhone(customer.contactNumber || '');
                    if (customer.branchId) setBranchId(customer.branchId);
                    if (customer.address) setInstallationAddress(customer.address);
                  }}
                  search={api.searchCustomers}
                  placeholder="Search name, code, phone, or address…"
                  inputClassName="h-8 text-xs font-semibold"
                  ariaLabel="Auto-fill from the customer directory"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={`block text-[11px] font-bold uppercase tracking-wider mb-1 text-slate-600 dark:text-slate-300`}>
                    Customer Name *
                  </label>
                  <input
                    type="text"
                    required
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="e.g. Aashish Subedi"
                    className={`w-full rounded-xl border px-3 py-2 text-xs font-bold focus:ring-2 focus:ring-blue-500 bg-white border-slate-300 text-slate-900 dark:bg-slate-800 dark:border-slate-700 dark:text-white`}
                  />
                </div>

                <div>
                  <label className={`block text-[11px] font-bold uppercase tracking-wider mb-1 text-slate-600 dark:text-slate-300`}>
                    Account / Code
                  </label>
                  <input
                    type="text"
                    required
                    value={customerCode}
                    onChange={(e) => setCustomerCode(e.target.value)}
                    className={`w-full rounded-xl border px-3 py-2 text-xs font-mono font-bold focus:ring-2 focus:ring-blue-500 bg-white border-slate-300 text-blue-700 dark:bg-slate-800 dark:border-slate-700 dark:text-blue-400`}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={`block text-[11px] font-bold uppercase tracking-wider mb-1 text-slate-600 dark:text-slate-300`}>
                    Contact Phone *
                  </label>
                  <input
                    type="text"
                    required
                    value={contactPhone}
                    onChange={(e) => setContactPhone(e.target.value)}
                    className={`w-full rounded-xl border px-3 py-2 text-xs font-semibold focus:ring-2 focus:ring-blue-500 bg-white border-slate-300 text-slate-900 dark:bg-slate-800 dark:border-slate-700 dark:text-white`}
                  />
                </div>

                <div>
                  <label className={`block text-[11px] font-bold uppercase tracking-wider mb-1 text-slate-600 dark:text-slate-300`}>
                    Serving Branch
                  </label>
                  <select
                    value={branchId}
                    onChange={(e) => setBranchId(e.target.value)}
                    className={`w-full rounded-xl border px-3 py-2 text-xs font-bold focus:ring-2 focus:ring-blue-500 bg-white border-slate-300 text-slate-900 dark:bg-slate-800 dark:border-slate-700 dark:text-white`}
                  >
                    {branches.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} ({b.code})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className={`block text-[11px] font-bold uppercase tracking-wider mb-1 text-slate-600 dark:text-slate-300`}>
                  Installation Address *
                </label>
                <input
                  type="text"
                  required
                  value={installationAddress}
                  onChange={(e) => setInstallationAddress(e.target.value)}
                  placeholder="e.g. Example Street, Example City"
                  className={`w-full rounded-xl border px-3 py-2 text-xs focus:ring-2 focus:ring-blue-500 bg-white border-slate-300 text-slate-900 dark:bg-slate-800 dark:border-slate-700 dark:text-white`}
                />
              </div>

              <div>
                <label className={`block text-[11px] font-bold uppercase tracking-wider mb-1 text-slate-600 dark:text-slate-300`}>
                  Device Hardware Model (from the serial register)
                </label>
                <input
                  type="text"
                  readOnly
                  value={
                    findRegisterRow(branchSerialRegister, deviceSerial)?.productName ||
                    (deviceSerial.trim() ? '— resolve the device serial first —' : '— pick a device serial —')
                  }
                  className={`w-full rounded-xl border px-3 py-2 text-xs font-bold bg-slate-100 border-slate-300 text-slate-700 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200`}
                />
              </div>

              {/* Highlighted Serial Inputs */}
              <div className={`p-4 rounded-xl border space-y-3 bg-blue-50/70 border-blue-200 dark:bg-blue-950/40 dark:border-blue-800/80`}>
                <span className={`text-xs font-bold block flex items-center gap-1 text-blue-900 dark:text-blue-300`}>
                  <Barcode className={`h-4 w-4 text-blue-500 dark:text-blue-400`} />
                  Hardware Device Identification Numbers
                </span>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={`block text-[10px] font-bold uppercase tracking-wider mb-1 text-blue-800 dark:text-blue-300`}>
                      Device Serial Number * <span className="font-normal normal-case">— PON &amp; MAC fill from the register</span>
                    </label>
                    <DeviceSerialInput
                      value={{ deviceSerial, ponSerial, macAddress }}
                      onChange={(next) => {
                        setDeviceSerial(next.deviceSerial);
                        setPonSerial(next.ponSerial || '');
                        setMacAddress(next.macAddress || '');
                        const row = findRegisterRow(branchSerialRegister, next.deviceSerial);
                        if (row?.productName) setProductName(String(row.productName));
                      }}
                      register={branchSerialRegister}
                      branchId={branchId}
                    />
                  </div>

                  <div>
                    <label className={`block text-[10px] font-bold uppercase tracking-wider mb-1 text-slate-600 dark:text-slate-400`}>
                      Vendor Purchase Bill Ref
                    </label>
                    <input
                      type="text"
                      value={purchaseBillRef}
                      onChange={(e) => setPurchaseBillRef(e.target.value)}
                      placeholder="e.g. BILL-9021"
                      className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs bg-white border-slate-300 text-slate-800 dark:bg-slate-800 dark:border-slate-700 dark:text-white`}
                    />
                  </div>
                </div>
              </div>

              <div className={`pt-2 flex items-center justify-end gap-3 border-t border-slate-200 dark:border-slate-800`}>
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className={`rounded-xl border px-4 py-2 text-xs font-semibold cursor-pointer border-slate-300 text-slate-600 hover:bg-slate-200 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800`}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-xl bg-blue-600 hover:bg-blue-700 px-5 py-2 text-xs font-bold text-white shadow-md shadow-blue-600/20 cursor-pointer"
                >
                  Save Device Record
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Toast Notification Banner */}
      {toastMessage && (
        <div className="fixed bottom-5 right-5 z-50 max-w-md bg-slate-900 text-white p-4 rounded-2xl shadow-2xl border border-slate-700 flex items-start gap-3 animate-slide-up">
          <CheckCircle2 className="h-5 w-5 text-emerald-400 shrink-0 mt-0.5" />
          <div className="flex-1 text-xs leading-relaxed font-medium">
            {toastMessage}
          </div>
          <button
            onClick={() => setToastMessage(null)}
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Trigger Approval Request Modal */}
      {approvalTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-3xl max-w-xl w-full border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden animate-in fade-in zoom-in-95">
            <div className="p-5 bg-gradient-to-r from-amber-500 to-amber-600 text-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-white/20 rounded-xl">
                  <Lock className="h-5 w-5 text-white" />
                </div>
                <div>
                  <h3 className="font-extrabold text-base">Send Approval Request</h3>
                  <p className="text-amber-100 text-xs">
                    Workflow Authorization: Branch Staff ➔ Inventory Manager / Super Admin
                  </p>
                </div>
              </div>
              <button aria-label="Close"
                type="button"
                onClick={() => setApprovalTarget(null)}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white transition-colors cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmSubmitApproval} className="p-6 space-y-4">
              <div className={`p-3.5 rounded-2xl border text-xs flex items-start gap-2.5 ${
                approvalTarget.targetStatus === 'ROUTER_COLLECTED'
                  ? 'bg-rose-50/90 border-rose-200 text-rose-950 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-200'
                  : 'bg-amber-50/80 border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200'
              }`}>
                <AlertTriangle className={`h-4 w-4 shrink-0 mt-0.5 ${
                  approvalTarget.targetStatus === 'ROUTER_COLLECTED'
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-amber-600 dark:text-amber-400'
                }`} />
                <div>
                  {approvalTarget.targetStatus === 'ROUTER_COLLECTED' ? (
                    <span>
                      <strong>Disconnect & Collection Workflow:</strong> Disconnecting a customer router will not immediately disconnect the device. A formal request is sent to an authorized person (Inventory Manager / Admin). Once approved, <strong>+1 unit will be added to inventory of the related branch</strong> and status will be updated to <strong>Router Collected</strong>.
                    </span>
                  ) : (
                    <span>
                      <strong>Role Restriction Notice:</strong> As a <strong>{currentUser?.role || 'Staff Member'}</strong>, changing status to <strong>{approvalTarget.targetStatus}</strong> requires formal approval. Upon authorization, the record will update automatically.
                    </span>
                  )}
                </div>
              </div>

              {/* Target Summary Card */}
              <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-2 text-xs">
                <div className="flex items-center justify-between font-bold text-slate-800 dark:text-slate-100">
                  <span>Customer: {approvalTarget.record.customerName}</span>
                  <span className="font-mono text-[10px] bg-slate-200 dark:bg-slate-700 px-2 py-0.5 rounded">
                    {approvalTarget.record.customerCode}
                  </span>
                </div>
                <div className="text-slate-500 flex items-center justify-between font-mono text-[11px]">
                  <span>Device SN: {approvalTarget.record.deviceSerial}</span>
                  <span>Model: {approvalTarget.record.productName}</span>
                </div>

                <div className="pt-2 border-t border-slate-200 dark:border-slate-700 flex items-center justify-between">
                  <span className="text-slate-500 font-semibold">Status Change:</span>
                  <div className="flex items-center gap-2 font-bold text-[11px]">
                    <span className="px-2 py-0.5 rounded bg-slate-200 text-slate-700">
                      {approvalTarget.record.status}
                    </span>
                    <span>➔</span>
                    <span className="px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-300 dark:bg-rose-950/80 dark:text-rose-300 uppercase">
                      {approvalTarget.targetStatus === 'ROUTER_COLLECTED' ? 'ROUTER COLLECTED' : approvalTarget.targetStatus}
                    </span>
                  </div>
                </div>
              </div>

              {/* Reason Input */}
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Reason / Justification for Request *
                </label>
                <textarea
                  required
                  rows={3}
                  value={approvalReason}
                  onChange={(e) => setApprovalReason(e.target.value)}
                  placeholder={
                    approvalTarget.targetStatus === 'ROUTER_COLLECTED'
                      ? "e.g. Customer requested service disconnect; ONU router and adapter inspected and collected in working condition..."
                      : "e.g. Customer returned ONU router in good condition. Requested deposit refund NPR 3,500..."
                  }
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 text-xs text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-amber-500"
                />
              </div>

              {/* Restock Toggle */}
              {(approvalTarget.targetStatus === 'ROUTER_COLLECTED' || approvalTarget.targetStatus === 'REFUND' || approvalTarget.targetStatus === 'IN_STOCK') && (
                <div className="flex items-center gap-2.5 p-3 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900">
                  <input
                    type="checkbox"
                    id="restockCheck"
                    checked={approvalRestock}
                    onChange={(e) => setApprovalRestock(e.target.checked)}
                    className="h-4 w-4 rounded border-blue-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                  />
                  <label htmlFor="restockCheck" className="text-xs font-bold text-blue-900 dark:text-blue-200 cursor-pointer">
                    Synchronize Inventory: Restock +1 unit back to related branch stock upon approval
                  </label>
                </div>
              )}

              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setApprovalTarget(null)}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingApproval}
                  className="px-5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-md shadow-amber-600/20 cursor-pointer disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>{isSubmittingApproval ? 'Submitting...' : 'Send Approval Request'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Hardware Warranty Device Exchange Modal

          NOTE (duplication audit, phase 1): this per-device modal and the
          full-page Device Exchange tab in StockOperations (sidebar
          "Device Exchange & Replacement") are two entry points to the SAME
          server operation — both submit api.exchangeCustomerDevice. The modal
          is the quick path from a specific customer device row; the
          StockOperations tab adds search/filter across all rental devices.
          Keep both in sync if exchange rules change. */}
      {isExchangeModalOpen && selectedDeviceForExchange && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-2xl rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
            {/* Modal Header */}
            <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/80 dark:bg-slate-800/60">
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-2xl bg-indigo-100 dark:bg-indigo-950 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
                  <RefreshCw className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="font-extrabold text-slate-900 dark:text-white text-sm">
                    Device Warranty Exchange Form
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Replace customer ONU router & record return disposition
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => {
                  setIsExchangeModalOpen(false);
                  setSelectedDeviceForExchange(null);
                }}
                className="h-8 w-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-500 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Modal Body / Form */}
            <form onSubmit={handlePerformExchange} className="p-5 space-y-4 overflow-y-auto flex-1 text-xs">
              {/* Existing Customer & Device Summary */}
              <div className="p-3.5 rounded-2xl bg-indigo-50/80 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-900 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-indigo-900 dark:text-indigo-300 uppercase tracking-wider">
                    Current Assigned Device (To Be Replaced)
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-200 dark:bg-indigo-900 text-indigo-900 dark:text-indigo-200">
                    {selectedDeviceForExchange.status}
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                  <div>
                    <span className="text-[10px] text-slate-500 block">Customer Name</span>
                    <strong className="text-slate-800 dark:text-slate-200 font-bold">{selectedDeviceForExchange.customerName}</strong>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500 block">Customer Code</span>
                    <strong className="text-slate-800 dark:text-slate-200 font-mono">{selectedDeviceForExchange.customerCode || 'N/A'}</strong>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500 block">Branch</span>
                    <strong className="text-slate-800 dark:text-slate-200 font-bold">
                      {branches.find(b => b.id === selectedDeviceForExchange.branchId)?.name || selectedDeviceForExchange.branchId}
                    </strong>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500 block">Current Model</span>
                    <strong className="text-slate-800 dark:text-slate-200 font-bold">{selectedDeviceForExchange.productName}</strong>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500 block">Current Serial #</span>
                    <strong className="text-indigo-700 dark:text-indigo-300 font-mono">{selectedDeviceForExchange.deviceSerial}</strong>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500 block">Current PON Serial</span>
                    <strong className="text-indigo-700 dark:text-indigo-300 font-mono">{selectedDeviceForExchange.ponSerial}</strong>
                  </div>
                </div>
              </div>

              {/* Exchange Reason & Return Disposition */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Exchange Reason / Fault Diagnosis *
                  </label>
                  <select
                    value={exchangeReason}
                    onChange={(e) => setExchangeReason(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-xs text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500"
                  >
                    <option value="Defective / Hardware Fault (No Power / Optical Loss)">Defective / Hardware Fault (No Power / Optical Loss)</option>
                    <option value="Frequent Reboot / Thermal Degradation">Frequent Reboot / Thermal Degradation</option>
                    <option value="Ethernet LAN Port / WAN Failure">Ethernet LAN Port / WAN Failure</option>
                    <option value="Customer Plan Upgrade (Dual Band 5G Migration)">Customer Plan Upgrade (Dual Band 5G Migration)</option>
                    <option value="Surge / Lightning Damage (RMA)">Surge / Lightning Damage (RMA)</option>
                    <option value="Physical Enclosure Damage / Burnt Power Adapter">Physical Enclosure Damage / Burnt Adapter</option>
                    <option value="Other Technical Replacement">Other Technical Replacement</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Returned Old Device Action *
                  </label>
                  <select
                    value={oldDeviceAction}
                    onChange={(e) => setOldDeviceAction(e.target.value as any)}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-xs text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500"
                  >
                    <option value="DAMAGE">Flag as Defective / Quarantined RMA Stock</option>
                    <option value="RESTOCK">Tested Working - Restock to Branch (+1 Stock)</option>
                    <option value="DISPOSED">Beyond Repair - Disposed / E-Waste Scrap</option>
                  </select>
                </div>
              </div>

              {/* Replacement Device Details */}
              <div className="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider flex items-center gap-1.5">
                    <Wifi className="h-3.5 w-3.5 text-indigo-600" />
                    <span>New Replacement Device Allocation</span>
                  </span>
                </div>

                {/* Replacement Product Model */}
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                    Replacement Model / Product
                  </label>
                  {products.length > 0 ? (
                    <select
                      value={exchangeProductName}
                      onChange={(e) => setExchangeProductName(e.target.value)}
                      className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-xs text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500"
                    >
                      {products.map((p) => (
                        <option key={p.id} value={p.name}>
                          {p.name} ({p.sku || p.category})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={exchangeProductName}
                      onChange={(e) => setExchangeProductName(e.target.value)}
                      className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-xs text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500"
                    />
                  )}
                </div>

                {/* New device serial — the ONLY field; PON/MAC come from the register */}
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                    New Device Serial # * <span className="font-normal">— PON &amp; MAC fill from the register</span>
                  </label>
                  <DeviceSerialInput
                    value={{ deviceSerial: exchangeNewSerial, ponSerial: exchangeNewPon, macAddress: exchangeNewMac }}
                    onChange={(next) => {
                      setExchangeNewSerial(next.deviceSerial);
                      setExchangeNewPon(next.ponSerial || '');
                      setExchangeNewMac(next.macAddress || '');
                      const row = findRegisterRow(branchSerialRegister, next.deviceSerial);
                      if (row?.productName) setExchangeProductName(String(row.productName));
                    }}
                    register={branchSerialRegister}
                    branchId={selectedDeviceForExchange?.branchId}
                    productName={exchangeProductName || selectedDeviceForExchange?.productName}
                    // The cache holds only this branch's IN_STOCK units, so ask
                    // the server about anything else — the inline hint then says
                    // CUSTOMER ASSIGNED / DAMAGED / other branch instead of
                    // "not in the register".
                    // A rejection must reach the field so it can show the
                    // retryable failure state instead of "not in the register".
                    lookup={(serial) => api.lookupExchangeSerial(serial, selectedDeviceForExchange?.branchId)}
                  />
                </div>
              </div>

              {/* Technician Notes */}
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Exchange Remarks / Technician Notes
                </label>
                <textarea
                  rows={2}
                  value={exchangeNotes}
                  onChange={(e) => setExchangeNotes(e.target.value)}
                  placeholder="e.g. Replaced defective 2.4G router on-site. Verified optical Rx power -19 dBm, tested internet connectivity..."
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-xs text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              {/* Action Buttons */}
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setIsExchangeModalOpen(false);
                    setSelectedDeviceForExchange(null);
                  }}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingExchange}
                  className="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-md shadow-indigo-600/20 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isSubmittingExchange ? 'animate-spin' : ''}`} />
                  <span>{isSubmittingExchange ? 'Processing Exchange...' : 'Confirm & Execute Exchange'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirmation Modal for Cancelling Disconnect Request */}
      {confirmCancelTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-xs animate-in fade-in">
          <div className={`w-full max-w-md rounded-3xl shadow-2xl border overflow-hidden p-6 space-y-4 bg-white border-slate-200 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-white`}>
            <div className="flex items-center gap-3">
              <div className="h-11 w-11 rounded-2xl bg-amber-100 dark:bg-amber-950/80 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                <AlertTriangle className="h-6 w-6" />
              </div>
              <div>
                <h3 className="font-extrabold text-base text-slate-900 dark:text-white">
                  Cancel Disconnect Request?
                </h3>
                <p className="text-xs text-slate-500 font-mono">
                  {confirmCancelTarget.request.requestNumber}
                </p>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs space-y-2">
              <div className="flex justify-between">
                <span className="text-slate-500">Customer:</span>
                <span className="font-bold text-slate-800 dark:text-slate-200">{confirmCancelTarget.record.customerName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Device Serial:</span>
                <span className="font-mono font-bold text-blue-600 dark:text-blue-400">{confirmCancelTarget.record.deviceSerial}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Requested Status:</span>
                <span className="font-bold text-rose-600 dark:text-rose-400">{confirmCancelTarget.request.requestedStatus}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Requested By:</span>
                <span className="font-semibold text-slate-700 dark:text-slate-300">{confirmCancelTarget.request.requestedByName}</span>
              </div>
              <p className="text-[11px] text-slate-600 dark:text-slate-300 pt-2 border-t border-slate-200 dark:border-slate-700">
                Cancelling will set the approval request status to <strong>CANCELLED</strong> in the Workflow Authorization Center. The customer device will remain in active <strong>Rental</strong> status.
              </p>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setConfirmCancelTarget(null)}
                className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer"
              >
                Keep Request
              </button>
              <button
                type="button"
                onClick={handleConfirmCancelApproval}
                disabled={cancellingRequestId === confirmCancelTarget.request.id}
                className="px-5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white text-xs font-bold flex items-center gap-1.5 shadow-md shadow-amber-600/20 cursor-pointer disabled:opacity-50"
              >
                <XCircle className={`h-4 w-4 ${cancellingRequestId ? 'animate-spin' : ''}`} />
                <span>{cancellingRequestId ? 'Cancelling...' : 'Confirm & Cancel Request'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
