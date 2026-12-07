import React, { useState } from 'react';
import { Building, X, CheckCircle2 } from 'lucide-react';
import { bulkTransferDevices } from '../services/api';

export default function InventoryBulkTransferModal({
  isOpen,
  onClose,
  selectedDeviceIds = new Set(),
  user,
  onSuccess
}) {
  const [transferPlace, setTransferPlace] = useState('');
  const [transferDate, setTransferDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [transferRemarks, setTransferRemarks] = useState('');
  const [transferSubmitting, setTransferSubmitting] = useState(false);
  const [transferSuccessMsg, setTransferSuccessMsg] = useState('');

  if (!isOpen) return null;

  const handleExecuteBulkTransfer = async (e) => {
    e.preventDefault();
    if (!transferPlace.trim()) {
      alert('Please select or enter target Stock Place');
      return;
    }
    setTransferSubmitting(true);
    try {
      const res = await bulkTransferDevices({
        ids: Array.from(selectedDeviceIds),
        stock_place: transferPlace.trim(),
        stock_place_date: transferDate,
        remarks: transferRemarks.trim(),
        performed_by: user?.name || user?.role || 'Operations Team'
      });
      if (res.success) {
        setTransferSuccessMsg(`Successfully transferred ${res.count} device(s) to ${transferPlace}!`);
        setTimeout(() => {
          setTransferSuccessMsg('');
          setTransferPlace('');
          setTransferRemarks('');
          onClose();
          onSuccess?.();
        }, 1500);
      }
    } catch (err) {
      alert(err.message);
    } finally {
      setTransferSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white border border-slate-200 rounded-3xl w-full max-w-md p-6 space-y-4 shadow-2xl animate-in zoom-in-95 duration-150">
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2 text-slate-900 font-bold text-base">
            <div className="p-2 bg-purple-50 text-purple-700 rounded-xl">
              <Building className="w-5 h-5" />
            </div>
            <div>
              <h3>Bulk Stock Place Transfer</h3>
              <p className="text-xs text-slate-500 font-normal">Reassign {selectedDeviceIds.size} selected devices</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-600 rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {transferSuccessMsg ? (
          <div className="p-5 bg-emerald-50 border border-emerald-200 rounded-2xl text-emerald-800 text-sm font-bold text-center space-y-2 animate-in zoom-in-95">
            <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
            <div>{transferSuccessMsg}</div>
            <p className="text-xs font-normal text-emerald-700">Stock records & movement logs updated successfully.</p>
          </div>
        ) : (
          <form onSubmit={handleExecuteBulkTransfer} className="space-y-3.5">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Target Stock Place / Branch *
              </label>
              <input
                type="text"
                required
                placeholder="e.g. TESTING CHENNAI, HYDERABAD HUB, VIJAYAWADA..."
                value={transferPlace}
                onChange={(e) => setTransferPlace(e.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 text-xs text-slate-900 font-semibold focus:outline-none focus:border-slate-800 focus:bg-white"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Stock Place Date *
              </label>
              <input
                type="date"
                required
                value={transferDate}
                onChange={(e) => setTransferDate(e.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 text-xs text-slate-900 font-mono focus:outline-none focus:border-slate-800 focus:bg-white"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Transfer Note / Courier Reference (Optional)
              </label>
              <input
                type="text"
                placeholder="e.g. Handed over to Ramesh or Sent via Courier #9921"
                value={transferRemarks}
                onChange={(e) => setTransferRemarks(e.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 text-xs text-slate-900 focus:outline-none focus:border-slate-800 focus:bg-white"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 border border-slate-200 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={transferSubmitting}
                className="px-5 py-2 bg-purple-600 hover:bg-purple-700 disabled:opacity-50 text-white rounded-xl text-xs font-bold shadow-md cursor-pointer transition-all"
              >
                {transferSubmitting ? 'Transferring...' : `Transfer ${selectedDeviceIds.size} Devices`}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
