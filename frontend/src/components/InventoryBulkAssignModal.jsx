import React, { useState } from 'react';
import { Truck, X, CheckCircle2, Sparkles, Building, Calendar, RefreshCw } from 'lucide-react';
import { bulkAssignDealer, detectDevicesByImeis } from '../services/api';

export default function InventoryBulkAssignModal({
  isOpen,
  onClose,
  deviceTypes = [],
  dealersSummary = [],
  user,
  onSuccess
}) {
  const [bulkAssignImeisText, setBulkAssignImeisText] = useState('');
  const [bulkAssignDetectedModel, setBulkAssignDetectedModel] = useState('');
  const [bulkAssignDeviceType, setBulkAssignDeviceType] = useState('');
  const [bulkAssignStockPlace, setBulkAssignStockPlace] = useState('');
  const [bulkAssignDate, setBulkAssignDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [bulkAssignRemarks, setBulkAssignRemarks] = useState('');
  const [bulkAssignSubmitting, setBulkAssignSubmitting] = useState(false);
  const [bulkAssignSuccessMsg, setBulkAssignSuccessMsg] = useState('');

  if (!isOpen) return null;

  const handleBulkAssignSubmit = async (e) => {
    e.preventDefault();
    if (!bulkAssignStockPlace.trim()) {
      alert('Please enter or select a Dealer / Stock Place');
      return;
    }
    const imeis = bulkAssignImeisText
      .split(/[\n,;\t\s]+/)
      .map(t => t.trim().toUpperCase())
      .filter(t => t.length >= 4);

    if (imeis.length === 0) {
      alert('Please enter at least one IMEI number');
      return;
    }

    setBulkAssignSubmitting(true);
    try {
      const res = await bulkAssignDealer({
        imeis,
        stock_place: bulkAssignStockPlace.trim(),
        stock_place_date: bulkAssignDate,
        remarks: bulkAssignRemarks,
        device_type_id: bulkAssignDeviceType.trim() || undefined,
        performed_by: user?.name || user?.username || 'Admin'
      });
      if (res.success) {
        setBulkAssignSuccessMsg(`✅ ${res.message}`);
        onSuccess?.();
        setTimeout(() => {
          setBulkAssignSuccessMsg('');
          setBulkAssignImeisText('');
          setBulkAssignDeviceType('');
          setBulkAssignStockPlace('');
          setBulkAssignRemarks('');
          onClose();
        }, 1300);
      }
    } catch (err) {
      alert('Failed: ' + err.message);
    } finally {
      setBulkAssignSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white border border-slate-200 rounded-3xl w-full max-w-lg p-6 space-y-4 shadow-2xl animate-in zoom-in-95 duration-150">
        
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2 text-indigo-700 font-bold text-base">
            <Truck className="w-5 h-5 text-indigo-600" />
            <span>Bulk Dispatch to Dealer / Branch</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-600 rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {bulkAssignSuccessMsg ? (
          <div className="p-5 bg-emerald-50 border border-emerald-200 rounded-2xl text-emerald-800 text-sm font-bold text-center space-y-2 animate-in zoom-in-95">
            <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
            <div>{bulkAssignSuccessMsg}</div>
            <p className="text-xs font-normal text-emerald-700">Stock place & movement logs updated successfully.</p>
          </div>
        ) : (
          <form onSubmit={handleBulkAssignSubmit} className="space-y-3.5">
            <p className="text-xs text-slate-500">
              Enter or paste device IMEIs to update their <strong>Stock Place</strong>, <strong>Stock Place Date</strong>, and <strong>Dealer Status</strong> in one click.
            </p>

            {/* IMEIs Input */}
            <div className="space-y-1">
              <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                <span>Device IMEIs (one per line, comma or space separated) *</span>
                <span className="text-[11px] font-normal text-slate-400">
                  {bulkAssignImeisText.split(/[\n,;\t\s]+/).filter(t => t.trim().length >= 4).length} IMEIs detected
                </span>
              </label>
              <textarea
                rows={4}
                required
                placeholder="864920050019101&#10;864920050019102&#10;864920050019103..."
                value={bulkAssignImeisText}
                onChange={(e) => {
                  const val = e.target.value;
                  setBulkAssignImeisText(val);
                  const tokens = val.split(/[\n,;\t\s]+/).map(t => t.trim().toUpperCase()).filter(t => t.length >= 4);
                  if (tokens.length > 0) {
                    detectDevicesByImeis(tokens.slice(0, 10)).then(res => {
                      if (res.success && res.detected_type_name) {
                        setBulkAssignDetectedModel(res.detected_type_name);
                        setBulkAssignDeviceType(prev => (!prev ? res.detected_type_name : prev));
                      }
                    }).catch(() => {});
                  } else {
                    setBulkAssignDetectedModel('');
                  }
                }}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 text-xs font-mono text-slate-800 focus:outline-none focus:border-indigo-500 focus:bg-white"
              />
            </div>

            {/* Device Type / Model */}
            <div className="space-y-2 p-3 bg-slate-50 border border-slate-200 rounded-2xl">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-indigo-600" /> Device Model / Type
                </label>
                {bulkAssignDetectedModel && (
                  <button
                    type="button"
                    onClick={() => setBulkAssignDeviceType(bulkAssignDetectedModel)}
                    className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-indigo-100 hover:bg-indigo-200 text-indigo-800 border border-indigo-200 transition-colors cursor-pointer flex items-center gap-1"
                    title="Click to apply auto-detected model"
                  >
                    <span>Detected: <strong>{bulkAssignDetectedModel}</strong></span>
                    <span className="text-[9px] bg-indigo-600 text-white px-1 rounded">Apply</span>
                  </button>
                )}
              </div>

              <input
                type="text"
                list="modal-device-types-datalist"
                placeholder="Type or select Device Model (e.g. VAMOSYS, TRACKNOW, VOLTY, AIS 140...)"
                value={bulkAssignDeviceType}
                onChange={(e) => setBulkAssignDeviceType(e.target.value)}
                className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
              />
              <datalist id="modal-device-types-datalist">
                {deviceTypes.map(dt => (
                  <option key={dt.id} value={dt.name}>
                    {dt.name} ({dt.category || 'GPS Tracker'})
                  </option>
                ))}
              </datalist>

              {deviceTypes.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                  <span className="text-[10px] text-slate-400 font-medium">Quick select:</span>
                  {deviceTypes.slice(0, 6).map(dt => {
                    const isSelected = bulkAssignDeviceType.trim().toLowerCase() === dt.name.toLowerCase();
                    return (
                      <button
                        key={dt.id}
                        type="button"
                        onClick={() => setBulkAssignDeviceType(dt.name)}
                        className={`px-2 py-0.5 rounded-lg text-[10px] font-semibold border transition-all cursor-pointer ${
                          isSelected
                            ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs font-bold'
                            : 'bg-white text-slate-600 border-slate-200 hover:border-indigo-300 hover:text-indigo-600'
                        }`}
                      >
                        {dt.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Dealer / Stock Place Name */}
            <div className="space-y-1">
              <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                <Building className="w-3.5 h-3.5 text-indigo-600" /> Dealer / Stock Place Name *
              </label>
              <input
                type="text"
                required
                list="modal-known-places-list"
                placeholder="e.g. VIJAYAWADA - RAMESH, HYDERABAD HUB..."
                value={bulkAssignStockPlace}
                onChange={(e) => setBulkAssignStockPlace(e.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 focus:outline-none focus:border-indigo-500 focus:bg-white"
              />
              <datalist id="modal-known-places-list">
                {dealersSummary.map((d, i) => (
                  <option key={i} value={d.stock_place} />
                ))}
              </datalist>
            </div>

            {/* Dispatch Date */}
            <div className="space-y-1">
              <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-indigo-600" /> Dispatch / Stock Place Date *
              </label>
              <input
                type="date"
                required
                value={bulkAssignDate}
                onChange={(e) => setBulkAssignDate(e.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 font-mono focus:outline-none focus:border-indigo-500 focus:bg-white"
              />
            </div>

            {/* Optional Remarks */}
            <div className="space-y-1">
              <label className="text-xs font-bold text-slate-700">
                Handover Note / Courier Reference (Optional)
              </label>
              <input
                type="text"
                placeholder="e.g. Sent via DTDC Courier #1234 or Handed over directly"
                value={bulkAssignRemarks}
                onChange={(e) => setBulkAssignRemarks(e.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-indigo-500 focus:bg-white"
              />
            </div>

            <div className="flex gap-2 justify-end pt-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium rounded-xl cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={bulkAssignSubmitting}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl flex items-center gap-1.5 shadow-xs cursor-pointer"
              >
                {bulkAssignSubmitting ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                )}
                Update Stock Place & Movement Logs
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
