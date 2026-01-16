import React, { useState } from 'react';
import { Upload, FileText, CheckCircle, Download, AlertCircle, Loader2 } from 'lucide-react';

// --- Utility Functions ---

/**
 * 簡易的なCSVパース関数 (カンマ区切り、クォート、改行対応)
 */
const parseCSV = (text) => {
  const rows = [];
  let currentRow = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const nextChar = text[i + 1];

    if (inQuotes) {
      if (char === '"' && nextChar === '"') {
        currentField += '"';
        i++;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        currentField += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ',') {
        currentRow.push(currentField.trim());
        currentField = '';
      } else if (char === '\r' || char === '\n') {
        currentRow.push(currentField.trim());
        if (currentRow.length > 0) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentField = '';
        if (char === '\r' && nextChar === '\n') i++;
      } else {
        currentField += char;
      }
    }
  }
  if (currentField || currentRow.length > 0) {
    currentRow.push(currentField.trim());
    rows.push(currentRow);
  }
  return rows;
};

/**
 * Pythonの read_robust に相当する、文字コードを試行する読み込み
 */
const readFileRobust = async (file) => {
  const buffer = await file.arrayBuffer();
  // 試行順序: UTF-8 (BOM付), Shift-JIS (cp932相当), UTF-8
  const encodings = ['utf-8', 'shift-jis'];
  
  for (const enc of encodings) {
    const decoder = new TextDecoder(enc);
    const text = decoder.decode(buffer);
    
    // 文字化けチェック（置換文字 \uFFFD が含まれていないか）
    if (!text.includes('\uFFFD')) {
      // BOM (UTF-8) を削除
      return text.replace(/^\uFEFF/, '');
    }
  }
  // 失敗時はデフォルトでUTF-8
  return new TextDecoder('utf-8').decode(buffer).replace(/^\uFEFF/, '');
};

/**
 * 計画データの日付パース (Pythonの parse_dt ロジックを再現)
 */
const parsePlanDate = (dateStr) => {
  try {
    if (!dateStr || !dateStr.includes('/')) return null;
    const m_d = dateStr.split('（')[0].trim();
    const [m, d] = m_d.split('/');
    const month = parseInt(m, 10);
    const day = parseInt(d, 10);
    if (isNaN(month) || isNaN(day)) return null;
    
    const year = month >= 12 ? '2025' : '2026';
    return `${year}${m.padStart(2, '0')}${d.padStart(2, '0')}`;
  } catch (e) {
    return null;
  }
};

const App = () => {
  const [odrFile, setOdrFile] = useState(null);
  const [orderFile, setOrderFile] = useState(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const processFiles = async () => {
    if (!odrFile || !orderFile) {
      setError("両方のファイルをアップロードしてください。");
      return;
    }

    setIsProcessing(true);
    setError(null);

    try {
      // 1. 実績 (ODR) の読み込み
      const odrText = await readFileRobust(odrFile);
      const odrRows = parseCSV(odrText);
      const odrHeaders = odrRows[0];
      const odrData = odrRows.slice(1).map(row => {
        const obj = {};
        odrHeaders.forEach((h, i) => { if(h) obj[h] = row[i]; });
        // Key作成 (Pythonの処理を忠実再現)
        const itemCode = (obj['商品コード'] || "").toString().replace(/'/g, "").replace(/^0+/, "");
        const bin = (obj['便区分'] || "").toString();
        const date = (obj['納品日'] || "").toString();
        obj._key = `${itemCode}_${bin}_${date}`;
        return obj;
      });

      // 2. 計画 (Order) の読み込み (Python: header=[3, 4])
      // インデックス3=4行目, 4=5行目
      const orderText = await readFileRobust(orderFile);
      const orderRows = parseCSV(orderText);
      
      if (orderRows.length < 5) throw new Error("計画ファイルの形式が正しくありません（ヘッダー行が足りません）。");

      const row3 = orderRows[3]; // Level 0
      const row4 = orderRows[4]; // Level 1

      // Python版のヘッダー平坦化ロジック
      const flatCols = [];
      let currentL0 = "";
      for (let i = 0; i < row3.length; i++) {
        const l0 = row3[i];
        const l1 = row4[i] || "";
        
        // Unnamed または空でない場合に Level 0 を更新
        if (l0 && !l0.toLowerCase().includes('unnamed')) {
          currentL0 = l0;
        }
        
        if (!l1 || l1.toLowerCase().includes('unnamed')) {
          flatCols.push(currentL0);
        } else {
          flatCols.push(`${currentL0}_${l1}`);
        }
      }

      // データ本体は 6行目(Index 5)から開始
      const orderDataRaw = orderRows.slice(5).map(row => {
        const obj = {};
        flatCols.forEach((h, i) => { if(h) obj[h] = row[i]; });
        return obj;
      });

      // 3. 計画を縦長(Melt相当)に変換して集計
      const planMap = new Map();

      orderDataRaw.forEach(row => {
        // '12/31_数量' のような形式を抽出
        flatCols.forEach(col => {
          if (!col.includes('/') || !col.includes('_')) return;

          const parts = col.split('_');
          const attr = parts.pop(); // 最後の要素（数量, 売価, 販促）
          const dateRaw = parts.join('_'); // 残りの日付部分
          
          const dateKey = parsePlanDate(dateRaw);
          if (!dateKey) return;

          const jan = (row['JANコード'] || "").toString().replace(/'/g, "").replace(/^0+/, "");
          const bin = (row['便区分'] || "").toString();
          const key = `${jan}_${bin}_${dateKey}`;

          if (!planMap.has(key)) {
            planMap.set(key, {
              JAN_key: jan,
              便_key: bin,
              納品日_key: dateKey,
              部門: row['部門'],
              商品名: row['商品名'],
              JANコード_元: row['JANコード'],
              計画数量: 0,
              計画売価: null,
              計画販促: null
            });
          }

          const entry = planMap.get(key);
          const valStr = row[col];
          if (attr === '数量') entry.計画数量 += (parseFloat(valStr) || 0);
          if (attr === '売価') entry.計画売価 = valStr;
          if (attr === '販促') entry.計画販促 = valStr;
        });
      });

      // 4. マージ (Outer Join)
      const mergedMap = new Map();

      // 実績ベースでマージ
      odrData.forEach(odr => {
        const key = odr._key;
        const plan = planMap.get(key);

        const row = {
          納品日: odr['納品日'] || (plan ? plan.納品日_key : ""),
          部門: (plan && plan.部門 ? plan.部門 : odr['部門']) || "",
          商品コード_最終: (odr['商品コード'] || (plan ? plan.JANコード_元 : "")) || "",
          商品名: (plan && plan.商品名 ? plan.商品名 : odr['商品名']) || "",
          発注数量: (parseFloat(odr['発注数量']) || 0) + (plan ? plan.計画数量 : 0),
          売単価: odr['売単価'] || (plan ? plan.計画売価 : ""),
          計画販促: plan ? plan.計画販促 : ""
        };
        mergedMap.set(key, row);
      });

      // 計画のみのデータを追加
      planMap.forEach((plan, key) => {
        if (!mergedMap.has(key)) {
          mergedMap.set(key, {
            納品日: plan.納品日_key,
            部門: plan.部門,
            商品コード_最終: plan.JANコード_元,
            商品名: plan.商品名,
            発注数量: plan.計画数量,
            売単価: plan.計画売価,
            計画販促: plan.計画販促
          });
        }
      });

      const finalData = Array.from(mergedMap.values());
      finalData.sort((a, b) => a.納品日.localeCompare(b.納品日));

      setResult(finalData);
    } catch (e) {
      console.error(e);
      setError(`エラーが発生しました: ${e.message}`);
    } finally {
      setIsProcessing(false);
    }
  };

  const downloadCSV = () => {
    if (!result) return;
    const headers = ['納品日', '部門', '商品コード_最終', '商品名', '発注数量', '売単価', '計画販促'];
    const csvRows = [headers.join(',')];

    result.forEach(row => {
      const values = headers.map(h => {
        const val = row[h] ?? "";
        return `"${val.toString().replace(/"/g, '""')}"`;
      });
      csvRows.push(values.join(','));
    });

    const csvString = csvRows.join('\n');
    const blob = new Blob(['\uFEFF' + csvString], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `final_merged_A_date_${new Date().getTime()}.csv`;
    link.click();
  };

  return (
    <div className="min-h-screen bg-slate-100 p-4 md:p-8 font-sans">
      <div className="max-w-4xl mx-auto">
        <header className="mb-10 text-center">
          <h1 className="text-4xl font-black text-slate-800 tracking-tight mb-2">CSV INTEGRATOR</h1>
          <p className="text-slate-500 font-medium italic">Robust merge logic for ODR and Plan data</p>
        </header>

        <div className="bg-white p-8 rounded-3xl shadow-sm border border-slate-200 mb-8">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-8 mb-8">
            <div className={`relative p-8 rounded-2xl border-2 border-dashed transition-all ${odrFile ? 'border-blue-500 bg-blue-50/30' : 'border-slate-300 hover:border-slate-400'}`}>
              <input type="file" className="absolute inset-0 opacity-0 cursor-pointer" accept=".csv" onChange={(e) => setOdrFile(e.target.files[0])} />
              <div className="text-center">
                <div className={`mx-auto w-12 h-12 flex items-center justify-center rounded-xl mb-4 ${odrFile ? 'bg-blue-500 text-white' : 'bg-slate-100 text-slate-400'}`}>
                  <FileText size={24} />
                </div>
                <p className="font-bold text-slate-700">{odrFile ? odrFile.name : '実績データ (ODR)'}</p>
                <p className="text-xs text-slate-400 mt-1">UTF-8 / SJIS 対応</p>
              </div>
            </div>

            <div className={`relative p-8 rounded-2xl border-2 border-dashed transition-all ${orderFile ? 'border-indigo-500 bg-indigo-50/30' : 'border-slate-300 hover:border-slate-400'}`}>
              <input type="file" className="absolute inset-0 opacity-0 cursor-pointer" accept=".csv" onChange={(e) => setOrderFile(e.target.files[0])} />
              <div className="text-center">
                <div className={`mx-auto w-12 h-12 flex items-center justify-center rounded-xl mb-4 ${orderFile ? 'bg-indigo-500 text-white' : 'bg-slate-100 text-slate-400'}`}>
                  <FileText size={24} />
                </div>
                <p className="font-bold text-slate-700">{orderFile ? orderFile.name : '計画データ (Order)'}</p>
                <p className="text-xs text-slate-400 mt-1">Header at row 4 & 5</p>
              </div>
            </div>
          </div>

          <div className="flex flex-col items-center gap-6">
            <button
              onClick={processFiles}
              disabled={isProcessing || !odrFile || !orderFile}
              className="group relative w-full md:w-64 py-4 bg-slate-900 text-white rounded-2xl font-bold text-lg transition-all hover:bg-black hover:scale-[1.02] disabled:bg-slate-300 disabled:scale-100 overflow-hidden"
            >
              {isProcessing ? (
                <div className="flex items-center justify-center gap-2">
                  <Loader2 className="animate-spin" /> 処理中...
                </div>
              ) : "実行開始"}
            </button>

            {error && (
              <div className="flex items-center gap-3 text-red-600 bg-red-50 border border-red-100 px-6 py-3 rounded-xl">
                <AlertCircle size={20} />
                <span className="text-sm font-bold">{error}</span>
              </div>
            )}
          </div>
        </div>

        {result && (
          <div className="bg-white rounded-3xl shadow-2xl overflow-hidden border border-slate-200">
            <div className="p-6 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h2 className="text-xl font-bold text-slate-800">処理結果 プレビュー</h2>
                <p className="text-sm text-slate-400 italic">Total: {result.length.toLocaleString()} rows</p>
              </div>
              <button
                onClick={downloadCSV}
                className="flex items-center gap-2 bg-emerald-500 hover:bg-emerald-600 text-white px-6 py-2.5 rounded-xl font-bold transition-colors shadow-lg shadow-emerald-200"
              >
                <Download size={18} /> CSV出力
              </button>
            </div>
            <div className="overflow-x-auto max-h-[500px]">
              <table className="w-full text-left text-sm border-collapse">
                <thead className="sticky top-0 bg-slate-50 border-b border-slate-200">
                  <tr>
                    {['納品日', '部門', '商品コード_最終', '商品名', '発注数量', '売単価'].map(h => (
                      <th key={h} className="p-4 font-bold text-slate-600 whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {result.slice(0, 100).map((row, idx) => (
                    <tr key={idx} className="hover:bg-slate-50 transition-colors">
                      <td className="p-4 font-mono text-slate-500">{row.納品日}</td>
                      <td className="p-4">{row.部門}</td>
                      <td className="p-4 font-medium text-slate-700">{row.商品コード_最終}</td>
                      <td className="p-4 max-w-xs truncate">{row.商品名}</td>
                      <td className="p-4 text-right pr-8 font-bold text-slate-900">{row.発注数量.toLocaleString()}</td>
                      <td className="p-4 text-right pr-8">{row.売単価}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {result.length > 100 && (
                <div className="p-4 text-center bg-slate-50 text-slate-400 text-xs font-medium italic">
                  Preview restricted to first 100 rows. Download full file to see all results.
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default App;
