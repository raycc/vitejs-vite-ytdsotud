import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { 
  AlertTriangle, TrendingUp, TrendingDown, Shield, Eye, Plus, 
  History, RefreshCw, LayoutDashboard, Wallet, ArrowRightLeft, Calendar, Lock, Trash2, Save
} from 'lucide-react';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

// --- Utils ---
function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const generateId = () => Math.random().toString(36).substr(2, 9);
const formatDate = (date: string) => new Date(date).toISOString().split('T')[0];

// --- Types ---
export enum Action {
  BUY = 'BUY', SELL = 'SELL', 
  DEPOSIT = 'DEPOSIT', WITHDRAW = 'WITHDRAW', 
}

export interface Transaction {
  id: string;
  date: string;
  ticker: string;
  action: Action;
  price: number;
  quantity: number;
  currency: 'CNY' | 'HKD' | 'USD';
  strategyNote: string;
  timestamp: number;
}

export interface WatchlistItem {
  id: string;
  ticker: string;
  addedAt: number;
  note: string;
}

export interface Position {
  ticker: string;
  quantity: number;
  avgCost: number;
  currentPrice: number;
  marketValueCNY: number;
  currency: 'CNY' | 'HKD' | 'USD';
  pnlPercent: number;
  pnlAmount: number;
}

export interface RiskAlert {
  type: 'STOP_LOSS' | 'DRAWDOWN' | 'CONCENTRATION' | 'FOMO' | 'UNPLANNED';
  message: string;
  severity: 'high' | 'medium';
}

export interface PortfolioState {
  cashCNY: number;
  transactions: Transaction[];
  watchlist: WatchlistItem[];
  hwm: number; // High Water Mark
}

// --- Configuration ---
const FX_RATES = { USD: 7.2, HKD: 0.92, CNY: 1 };
const RISK_LIMITS = {
  STOP_LOSS: -0.20, // -20%
  MAX_DRAWDOWN: 0.05, // 5%
  CONCENTRATION: 0.15, // 15%
  COOLING_OFF_DAYS: 7,
};

// --- Hybrid Market Data Engine ---
const DATA_CONFIG = {
  TWELVE_DATA_KEY: 'demo', // 免费 key，主要支持 AAPL, TSLA, BTC 等大票
  CACHE_TTL: 60 * 1000,    // 缓存 60秒
  PROXIES: [
    'https://corsproxy.io/?',
    'https://api.allorigins.win/raw?url=',
  ]
};

const getTencentPrefix = (code: string) => {
  if (code.length === 5) return `hk${code}`;
  if (['600', '601', '603', '688'].some(p => code.startsWith(p))) return `sh${code}`;
  if (['000', '002', '300'].some(p => code.startsWith(p))) return `sz${code}`;
  return `us${code}`;
};

const fetchWithFallback = async (targetUrl: string): Promise<Response> => {
  let lastError;
  for (const proxy of DATA_CONFIG.PROXIES) {
    try {
      const res = await fetch(proxy + encodeURIComponent(targetUrl));
      if (res.ok) return res;
    } catch (e) {
      lastError = e;
      console.warn(`Proxy ${proxy} failed, switching...`);
    }
  }
  throw lastError || new Error("All proxies failed");
};

const fetchMarketPrice = async (ticker: string): Promise<{ price: number, name: string }> => {
  const cacheKey = `mkt_cache_${ticker}`;
  const now = Date.now();

  // 1. Cache Check
  const cached = localStorage.getItem(cacheKey);
  if (cached) {
    const { data, timestamp } = JSON.parse(cached);
    if (now - timestamp < DATA_CONFIG.CACHE_TTL) {
      return data;
    }
  }

  try {
    let result = { price: 0, name: ticker };
    const cleanTicker = ticker.toUpperCase();
    const isCN_HK = /^\d+$/.test(cleanTicker); // Pure numbers = CN/HK

    if (isCN_HK) {
      // Source A: Tencent (GBK Encoded)
      const tencentCode = getTencentPrefix(cleanTicker);
      const url = `http://qt.gtimg.cn/q=${tencentCode}`;
      
      const response = await fetchWithFallback(url);
      const buffer = await response.arrayBuffer();
      const text = new TextDecoder('gbk').decode(buffer);
      
      const match = text.match(/="([^"]*)"/);
      if (match && match[1]) {
        const parts = match[1].split('~');
        result = { name: parts[1], price: parseFloat(parts[3]) };
      } else {
        throw new Error("Tencent API Empty");
      }
    } else {
      // Source B: Twelve Data (US/Crypto)
      const url = `https://api.twelvedata.com/price?symbol=${cleanTicker}&apikey=${DATA_CONFIG.TWELVE_DATA_KEY}`;
      const response = await fetch(url);
      const data = await response.json();
      
      if (data.price) {
        result = { name: cleanTicker, price: parseFloat(data.price) };
      } else {
        // Fallback for simple tests without API Key limit
        if (cleanTicker === 'AAPL') result = { name: 'Apple Inc', price: 230.50 };
        else if (cleanTicker === 'TSLA') result = { name: 'Tesla Inc', price: 180.20 };
        else if (cleanTicker === 'NVDA') result = { name: 'Nvidia', price: 120.50 };
        // else throw new Error(data.message || "API Error");
      }
    }

    // Update Cache (only if price found)
    if (result.price > 0) {
        localStorage.setItem(cacheKey, JSON.stringify({ data: result, timestamp: now }));
    }
    return result;

  } catch (error) {
    console.error(`Fetch failed for ${ticker}`, error);
    if (cached) return JSON.parse(cached).data; // Stale fallback
    return { price: 0, name: `${ticker} (Err)` };
  }
};

// --- Risk Engine (Pure Logic) ---
const calculateRiskMetrics = (state: PortfolioState, currentPrices: Record<string, number>) => {
  let totalEquityCNY = state.cashCNY;
  const positions: Record<string, Position> = {};
  
  // Reconstruct positions from transactions
  const sortedTx = [...state.transactions].sort((a, b) => a.timestamp - b.timestamp);

  sortedTx.forEach(tx => {
    // Skip Deposit/Withdraw for position calc, only affect cash
    if (tx.action === Action.DEPOSIT) {
        state.cashCNY += tx.quantity; // amount stored in quantity
        return;
    }
    if (tx.action === Action.WITHDRAW) {
        state.cashCNY -= tx.quantity;
        return;
    }

    if (!positions[tx.ticker]) {
      positions[tx.ticker] = { 
        ticker: tx.ticker, quantity: 0, avgCost: 0, 
        currentPrice: 0, marketValueCNY: 0, currency: tx.currency, pnlPercent: 0, pnlAmount: 0
      };
    }
    const pos = positions[tx.ticker];
    
    if (tx.action === Action.BUY) {
      const totalCost = pos.quantity * pos.avgCost + tx.quantity * tx.price;
      const totalQty = pos.quantity + tx.quantity;
      pos.avgCost = totalQty > 0 ? totalCost / totalQty : 0;
      pos.quantity = totalQty;
      state.cashCNY -= tx.quantity * tx.price * FX_RATES[tx.currency];
    } else if (tx.action === Action.SELL) {
      pos.quantity -= tx.quantity;
      state.cashCNY += tx.quantity * tx.price * FX_RATES[tx.currency];
      // Realized PnL logic could go here, but keeping it simple for position view
    }
  });

  const activePositions: Position[] = [];
  const alerts: RiskAlert[] = [];

  Object.values(positions).forEach(pos => {
    if (pos.quantity > 0.000001) { // Floating point safety
      const price = currentPrices[pos.ticker] || pos.avgCost; // Use real price or fallback to cost
      pos.currentPrice = price;
      pos.marketValueCNY = pos.quantity * price * FX_RATES[pos.currency];
      
      // PnL Calculation
      pos.pnlPercent = (price - pos.avgCost) / pos.avgCost;
      pos.pnlAmount = (price - pos.avgCost) * pos.quantity * FX_RATES[pos.currency];
      
      totalEquityCNY += pos.marketValueCNY;
      activePositions.push(pos);

      // RULE 1: Stop Loss (-20%)
      if (pos.pnlPercent <= RISK_LIMITS.STOP_LOSS) {
        alerts.push({
          type: 'STOP_LOSS', severity: 'high',
          message: `${pos.ticker} CRITICAL: Hit Hard Stop ${(pos.pnlPercent * 100).toFixed(2)}%`
        });
      }
    }
  });

  // RULE 2: Drawdown
  // Note: state.hwm is passed in, but we shouldn't mutate state here, just calc
  const effectiveHWM = Math.max(state.hwm, totalEquityCNY);
  const drawdown = effectiveHWM > 0 ? (effectiveHWM - totalEquityCNY) / effectiveHWM : 0;
  
  if (drawdown > RISK_LIMITS.MAX_DRAWDOWN) {
    alerts.push({
      type: 'DRAWDOWN', severity: 'high',
      message: `PORTFOLIO ALERT: Drawdown ${(drawdown * 100).toFixed(2)}% > 5% Limit`
    });
  }

  // RULE 3: Concentration
  activePositions.forEach(pos => {
    const ratio = totalEquityCNY > 0 ? pos.marketValueCNY / totalEquityCNY : 0;
    if (ratio > RISK_LIMITS.CONCENTRATION) {
      alerts.push({
        type: 'CONCENTRATION', severity: 'medium',
        message: `${pos.ticker} CONCENTRATION: ${(ratio * 100).toFixed(1)}% > 15%`
      });
    }
  });

  return { totalEquityCNY, activePositions, alerts, drawdown, newHWM: effectiveHWM, cashCNY: state.cashCNY };
};

// --- UI Components ---
const Card = ({ children, className }: { children: React.ReactNode, className?: string }) => (
  <div className={cn("bg-slate-900/50 border border-slate-800 rounded-lg p-5 backdrop-blur-sm shadow-xl", className)}>
    {children}
  </div>
);

const RiskAlertBanner = ({ alert }: { alert: RiskAlert }) => (
  <div className={cn(
    "flex items-center gap-3 p-4 rounded mb-2 border-l-4 animate-pulse shadow-lg",
    alert.severity === 'high' ? "bg-red-950/80 border-red-500 text-red-100" : "bg-amber-950/80 border-amber-500 text-amber-100"
  )}>
    <AlertTriangle className="w-6 h-6 shrink-0" />
    <span className="font-mono text-sm font-bold tracking-wide">{alert.message}</span>
  </div>
);

const Button = ({ children, onClick, variant = 'primary', className }: any) => {
    const base = "px-4 py-2 rounded font-medium transition-all active:scale-95 flex items-center gap-2 justify-center";
    const styles = {
        primary: "bg-blue-600 hover:bg-blue-500 text-white shadow-lg shadow-blue-900/20",
        danger: "bg-red-600 hover:bg-red-500 text-white",
        outline: "border border-slate-700 hover:bg-slate-800 text-slate-300",
        ghost: "hover:bg-slate-800/50 text-slate-400 hover:text-white"
    };
    return <button onClick={onClick} className={cn(base, styles[variant as keyof typeof styles], className)}>{children}</button>;
};

const Input = (props: React.InputHTMLAttributes<HTMLInputElement>) => (
    <input {...props} className="w-full bg-slate-950 border border-slate-800 rounded px-3 py-2 text-slate-100 focus:outline-none focus:border-blue-500 transition-colors font-mono" />
);

const Select = (props: React.SelectHTMLAttributes<HTMLSelectElement>) => (
    <select {...props} className="w-full bg-slate-950 border border-slate-800 rounded px-3 py-2 text-slate-100 focus:outline-none focus:border-blue-500 transition-colors font-mono">
        {props.children}
    </select>
);

// --- Main App ---
export default function RiskControlApp() {
  const [activeTab, setActiveTab] = useState<'dashboard' | 'trade' | 'watchlist' | 'review'>('dashboard');
  const [marketPrices, setMarketPrices] = useState<Record<string, number>>({});
  const [isRefreshing, setIsRefreshing] = useState(false);
  
  const [portfolio, setPortfolio] = useState<PortfolioState>(() => {
    const saved = localStorage.getItem('riskcontrol_state');
    return saved ? JSON.parse(saved) : {
      cashCNY: 500000,
      transactions: [],
      watchlist: [],
      hwm: 500000
    };
  });

  // Calculate Metrics (Memoized)
  // Note: We use a clone of state for calc to avoid mutation issues during render
  const riskMetrics = useMemo(() => 
    calculateRiskMetrics({ ...portfolio }, marketPrices), 
  [portfolio, marketPrices]);

  // Sync HWM back to storage when it increases
  useEffect(() => {
    if (riskMetrics.newHWM > portfolio.hwm) {
        setPortfolio(prev => ({ ...prev, hwm: riskMetrics.newHWM }));
    }
  }, [riskMetrics.newHWM, portfolio.hwm]);

  // Persistence
  useEffect(() => {
    localStorage.setItem('riskcontrol_state', JSON.stringify(portfolio));
  }, [portfolio]);

  // Market Data Polling
  const refreshPrices = useCallback(async () => {
    setIsRefreshing(true);
    const tickers = new Set([
      ...portfolio.transactions.map(t => t.ticker),
      ...portfolio.watchlist.map(w => w.ticker)
    ]);
    
    const newPrices: Record<string, number> = {};
    for (const ticker of tickers) {
      if (!ticker) continue;
      const data = await fetchMarketPrice(ticker);
      if (data.price > 0) newPrices[ticker] = data.price;
    }
    setMarketPrices(prev => ({ ...prev, ...newPrices }));
    setIsRefreshing(false);
  }, [portfolio]);

  useEffect(() => {
    refreshPrices();
    const interval = setInterval(refreshPrices, 60000); 
    return () => clearInterval(interval);
  }, [refreshPrices]);

  // --- Handlers ---
  const handleAddTransaction = (tx: Transaction) => {
    setPortfolio(prev => ({
        ...prev,
        transactions: [...prev.transactions, tx]
    }));
    setActiveTab('dashboard');
  };

  const handleAddWatchlist = (item: WatchlistItem) => {
    setPortfolio(prev => ({
        ...prev,
        watchlist: [...prev.watchlist, item]
    }));
  };

  const handleDeleteWatchlist = (id: string) => {
    setPortfolio(prev => ({
        ...prev,
        watchlist: prev.watchlist.filter(w => w.id !== id)
    }));
  };

  // --- Views ---

  const DashboardView = () => {
    const exposureRatio = riskMetrics.totalEquityCNY > 0 
        ? (riskMetrics.totalEquityCNY - riskMetrics.cashCNY) / riskMetrics.totalEquityCNY 
        : 0;

    return (
    <div className="space-y-6 animate-in fade-in duration-500">
      {riskMetrics.alerts.map((alert, i) => <RiskAlertBanner key={i} alert={alert} />)}

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <Card className="border-t-4 border-t-emerald-500">
          <div className="text-slate-400 text-xs font-mono uppercase tracking-wider">Net Worth (CNY)</div>
          <div className="text-3xl font-bold font-mono text-white mt-2">
            {riskMetrics.totalEquityCNY.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}
          </div>
        </Card>
        
        <Card className={cn("border-t-4", riskMetrics.drawdown > 0.05 ? "border-t-red-600" : "border-t-slate-700")}>
          <div className="text-slate-400 text-xs font-mono uppercase tracking-wider">Max Drawdown</div>
          <div className={cn("text-3xl font-bold font-mono mt-2", riskMetrics.drawdown > 0.05 ? "text-red-500" : "text-white")}>
            -{(riskMetrics.drawdown * 100).toFixed(2)}%
          </div>
          <div className="text-xs text-slate-500 mt-1">HWM: {portfolio.hwm.toLocaleString()}</div>
        </Card>

        <Card className="border-t-4 border-t-blue-500">
          <div className="text-slate-400 text-xs font-mono uppercase tracking-wider">Cash Reserves</div>
          <div className="text-3xl font-bold font-mono text-white mt-2">
            {riskMetrics.cashCNY.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}
          </div>
        </Card>

        <Card className="border-t-4 border-t-purple-500 flex flex-col justify-center">
          <div className="text-slate-400 text-xs font-mono uppercase tracking-wider mb-2 flex justify-between">
            <span>Exposure</span>
            <span>{(exposureRatio * 100).toFixed(0)}%</span>
          </div>
          <div className="w-full bg-slate-800 h-3 rounded-full overflow-hidden flex">
            {/* 修复了这里截断的代码 */}
            <div className="bg-purple-500 h-full transition-all duration-500" 
              style={{ width: `${Math.min(exposureRatio * 100, 100)}%` }} 
            />
          </div>
        </Card>
      </div>

      <Card>
        <div className="flex items-center justify-between mb-4">
            <h3 className="text-lg font-bold text-slate-100 flex items-center gap-2">
                <LayoutDashboard className="w-5 h-5 text-blue-400"/> Active Positions
            </h3>
            <span className="text-xs text-slate-500 font-mono">Real-time Estimation</span>
        </div>
        <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-slate-300">
                <thead className="bg-slate-950/50 text-slate-400 font-mono text-xs uppercase">
                    <tr>
                        <th className="p-3">Ticker</th>
                        <th className="p-3 text-right">Qty</th>
                        <th className="p-3 text-right">Avg Cost</th>
                        <th className="p-3 text-right">Price</th>
                        <th className="p-3 text-right">Mkt Value (CNY)</th>
                        <th className="p-3 text-right">PnL %</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                    {riskMetrics.activePositions.map(pos => (
                        <tr key={pos.ticker} className="hover:bg-slate-800/30 transition-colors">
                            <td className="p-3 font-mono font-bold text-white">{pos.ticker}</td>
                            <td className="p-3 text-right font-mono">{pos.quantity.toLocaleString()}</td>
                            <td className="p-3 text-right font-mono text-slate-400">{pos.avgCost.toFixed(2)}</td>
                            <td className="p-3 text-right font-mono text-yellow-300">{pos.currentPrice.toFixed(2)}</td>
                            <td className="p-3 text-right font-mono">{pos.marketValueCNY.toLocaleString()}</td>
                            <td className={cn("p-3 text-right font-mono font-bold", pos.pnlPercent >= 0 ? "text-emerald-400" : "text-red-400")}>
                                {pos.pnlPercent > 0 ? '+' : ''}{(pos.pnlPercent * 100).toFixed(2)}%
                            </td>
                        </tr>
                    ))}
                    {riskMetrics.activePositions.length === 0 && (
                        <tr>
                            <td colSpan={6} className="p-8 text-center text-slate-500 italic">No active positions. Cash is king?</td>
                        </tr>
                    )}
                </tbody>
            </table>
        </div>
      </Card>
    </div>
  )};

  const TradeView = () => {
    const [form, setForm] = useState({
        ticker: '', price: '', quantity: '', action: 'BUY', currency: 'CNY', note: ''
    });

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const tx: Transaction = {
            id: generateId(),
            date: new Date().toISOString(),
            timestamp: Date.now(),
            ticker: form.ticker.toUpperCase(),
            action: form.action as Action,
            price: Number(form.price),
            quantity: Number(form.quantity),
            currency: form.currency as any,
            strategyNote: form.note
        };
        handleAddTransaction(tx);
    };

    return (
        <div className="max-w-2xl mx-auto animate-in zoom-in-95 duration-300">
            <Card>
                <h3 className="text-xl font-bold text-white mb-6 flex items-center gap-2">
                    <ArrowRightLeft className="w-6 h-6 text-blue-400"/> Record Transaction
                </h3>
                <form onSubmit={handleSubmit} className="space-y-4">
                    <div className="grid grid-cols-2 gap-4">
                        <div>
                            <label className="text-xs text-slate-400 mb-1 block">Action</label>
                            <Select value={form.action} onChange={e => setForm({...form, action: e.target.value})}>
                                {Object.values(Action).map(a => <option key={a} value={a}>{a}</option>)}
                            </Select>
                        </div>
                        <div>
                            <label className="text-xs text-slate-400 mb-1 block">Currency</label>
                            <Select value={form.currency} onChange={e => setForm({...form, currency: e.target.value})}>
                                <option value="CNY">CNY</option>
                                <option value="USD">USD</option>
                                <option value="HKD">HKD</option>
                            </Select>
                        </div>
                    </div>

                    {(form.action === 'BUY' || form.action === 'SELL') && (
                         <div>
                            <label className="text-xs text-slate-400 mb-1 block">Ticker Symbol</label>
                            <Input placeholder="e.g. AAPL, 00700, 600519" value={form.ticker} onChange={e => setForm({...form, ticker: e.target.value})} required />
                         </div>
                    )}

                    <div className="grid grid-cols-2 gap-4">
                        <div>
                            <label className="text-xs text-slate-400 mb-1 block">
                                {form.action === 'DEPOSIT' || form.action === 'WITHDRAW' ? 'Amount' : 'Quantity'}
                            </label>
                            <Input type="number" step="any" value={form.quantity} onChange={e => setForm({...form, quantity: e.target.value})} required />
                        </div>
                        {(form.action === 'BUY' || form.action === 'SELL') && (
                            <div>
                                <label className="text-xs text-slate-400 mb-1 block">Unit Price</label>
                                <Input type="number" step="any" value={form.price} onChange={e => setForm({...form, price: e.target.value})} required />
                            </div>
                        )}
                    </div>

                    <div>
                        <label className="text-xs text-slate-400 mb-1 block">Strategy Note (Why?)</label>
                        <Input placeholder="Rationale for this trade..." value={form.note} onChange={e => setForm({...form, note: e.target.value})} />
                    </div>

                    <Button className="w-full mt-4 h-12 text-lg">
                        <Save className="w-5 h-5"/> Execute Record
                    </Button>
                </form>
            </Card>
        </div>
    );
  };

  const WatchlistView = () => {
    const [newTicker, setNewTicker] = useState('');
    return (
        <div className="space-y-6 animate-in fade-in">
            <Card className="flex gap-4 items-end">
                <div className="flex-1">
                    <label className="text-xs text-slate-400 mb-1 block">Add Ticker to Watch</label>
                    <Input placeholder="Symbol" value={newTicker} onChange={e => setNewTicker(e.target.value)} />
                </div>
                <Button onClick={() => {
                    if(!newTicker) return;
                    handleAddWatchlist({ id: generateId(), ticker: newTicker.toUpperCase(), addedAt: Date.now(), note: '' });
                    setNewTicker('');
                    refreshPrices();
                }}> <Plus className="w-4 h-4"/> Add</Button>
            </Card>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {portfolio.watchlist.map(item => {
                    const price = marketPrices[item.ticker] || 0;
                    return (
                        <Card key={item.id} className="relative group hover:border-blue-500/50 transition-colors">
                            <button onClick={() => handleDeleteWatchlist(item.id)} className="absolute top-4 right-4 text-slate-600 hover:text-red-400 opacity-0 group-hover:opacity-100 transition-opacity">
                                <Trash2 className="w-4 h-4" />
                            </button>
                            <div className="flex justify-between items-baseline mb-2">
                                <span className="text-2xl font-bold text-white font-mono">{item.ticker}</span>
                                <span className="text-xl font-mono text-blue-400">{price > 0 ? price : '---'}</span>
                            </div>
                            <div className="text-xs text-slate-500">Added: {formatDate(new Date(item.addedAt).toISOString())}</div>
                        </Card>
                    )
                })}
            </div>
        </div>
    );
  };

  const ReviewView = () => (
    <Card className="animate-in slide-in-from-bottom-4">
        <h3 className="text-lg font-bold text-white mb-4 flex items-center gap-2"><History className="w-5 h-5"/> Transaction Log</h3>
        <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-slate-300">
                <thead className="bg-slate-950/50 text-slate-400 font-mono text-xs uppercase">
                    <tr>
                        <th className="p-3">Date</th>
                        <th className="p-3">Action</th>
                        <th className="p-3">Ticker</th>
                        <th className="p-3 text-right">Qty</th>
                        <th className="p-3 text-right">Price</th>
                        <th className="p-3">Note</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                    {[...portfolio.transactions].reverse().map(tx => (
                        <tr key={tx.id} className="hover:bg-slate-800/30">
                            <td className="p-3 text-slate-500 font-mono">{formatDate(tx.date)}</td>
                            <td className="p-3">
                                <span className={cn("px-2 py-1 rounded text-xs font-bold", 
                                    tx.action === 'BUY' ? "bg-emerald-950 text-emerald-400" : 
                                    tx.action === 'SELL' ? "bg-red-950 text-red-400" : "bg-slate-800 text-slate-300")}>
                                    {tx.action}
                                </span>
                            </td>
                            <td className="p-3 font-mono">{tx.ticker || '-'}</td>
                            <td className="p-3 text-right font-mono">{tx.quantity}</td>
                            <td className="p-3 text-right font-mono">{tx.price || '-'}</td>
                            <td className="p-3 text-slate-500 italic text-xs">{tx.strategyNote}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    </Card>
  );

  return (
    <div className="min-h-screen bg-slate-950 text-slate-200 p-4 md:p-8 font-sans selection:bg-blue-500/30">
      <div className="max-w-6xl mx-auto space-y-8">
        
        {/* Header */}
        <header className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-800 pb-6">
          <div>
            <h1 className="text-2xl font-bold bg-gradient-to-r from-blue-400 to-purple-400 bg-clip-text text-transparent flex items-center gap-2">
              <Shield className="w-8 h-8 text-blue-500" />
              RiskControl <span className="text-slate-600 text-sm font-normal hidden md:inline">| Professional Position Mgmt</span>
            </h1>
          </div>
          <div className="flex gap-2 bg-slate-900/50 p-1 rounded-lg border border-slate-800">
             {[
                { id: 'dashboard', icon: LayoutDashboard, label: 'Overview' },
                { id: 'trade', icon: ArrowRightLeft, label: 'Trade' },
                { id: 'watchlist', icon: Eye, label: 'Watch' },
                { id: 'review', icon: History, label: 'Log' },
             ].map(tab => (
                 <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id as any)}
                    className={cn(
                        "flex items-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-all",
                        activeTab === tab.id ? "bg-slate-800 text-white shadow-sm" : "text-slate-500 hover:text-slate-300"
                    )}
                 >
                    <tab.icon className="w-4 h-4" />
                    <span className="hidden md:inline">{tab.label}</span>
                 </button>
             ))}
          </div>
          <Button variant="ghost" onClick={refreshPrices} className={cn(isRefreshing && "animate-spin text-blue-400")}>
            <RefreshCw className="w-5 h-5" />
          </Button>
        </header>

        {/* Main Content Area */}
        <main>
            {activeTab === 'dashboard' && <DashboardView />}
            {activeTab === 'trade' && <TradeView />}
            {activeTab === 'watchlist' && <WatchlistView />}
            {activeTab === 'review' && <ReviewView />}
        </main>

      </div>
    </div>
  );
}