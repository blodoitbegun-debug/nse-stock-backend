const express = require('express');
const axios = require('axios');
const cors = require('cors');
const Redis = require('ioredis');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Redis client (optional - works without it too)
let redisClient;
try {
  redisClient = new Redis({
    host: process.env.REDIS_HOST || 'localhost',
    port: process.env.REDIS_PORT || 6379,
    retryStrategy: () => null, // Don't retry if Redis is unavailable
  });
  console.log('✓ Redis connected');
} catch (err) {
  console.log('⚠ Running without Redis cache');
  redisClient = null;
}

// Helper function to get from cache
async function getFromCache(key) {
  if (!redisClient) return null;
  try {
    const cached = await redisClient.get(key);
    return cached ? JSON.parse(cached) : null;
  } catch (err) {
    return null;
  }
}

// Helper function to set cache
async function setCache(key, value, ttlSeconds) {
  if (!redisClient) return;
  try {
    await redisClient.setex(key, ttlSeconds, JSON.stringify(value));
  } catch (err) {
    console.error('Cache set error:', err);
  }
}

// Search stocks by name or symbol
app.get('/api/search', async (req, res) => {
  try {
    const { query } = req.query;
    
    if (!query || query.length < 2) {
      return res.json([]);
    }

    // Check cache first
    const cacheKey = `search:${query.toUpperCase()}`;
    const cached = await getFromCache(cacheKey);
    if (cached) {
      console.log(`✓ Cache hit for search: ${query}`);
      return res.json(cached);
    }

    // Call Yahoo Finance Search API
    const searchUrl = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=15&newsCount=0&region=IN`;
    
    const response = await axios.get(searchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });

    // Filter for NSE stocks only
    const stocks = response.data.quotes
      .filter(q => q.exchange === 'NSI' || q.symbol.endsWith('.NS'))
      .map(q => ({
        symbol: q.symbol.replace('.NS', ''),
        fullSymbol: q.symbol.endsWith('.NS') ? q.symbol : `${q.symbol}.NS`,
        name: q.longname || q.shortname || q.symbol,
        exchange: 'NSE',
        type: q.quoteType || 'EQUITY'
      }))
      .slice(0, 10); // Limit to 10 results

    // Cache for 1 hour
    await setCache(cacheKey, stocks, 3600);
    
    console.log(`✓ Search results for "${query}": ${stocks.length} stocks`);
    res.json(stocks);

  } catch (error) {
    console.error('Search error:', error.message);
    res.status(500).json({ error: 'Failed to search stocks', message: error.message });
  }
});

// Get detailed stock information
app.get('/api/stock/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params;
    const fullSymbol = symbol.endsWith('.NS') ? symbol : `${symbol}.NS`;

    // Check cache (5 seconds for live data)
    const cacheKey = `stock:${fullSymbol}`;
    const cached = await getFromCache(cacheKey);
    if (cached) {
      console.log(`✓ Cache hit for stock: ${symbol}`);
      return res.json(cached);
    }

    // Call Yahoo Finance Quote API
    const quoteUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${fullSymbol}`;
    
    const response = await axios.get(quoteUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });

    const result = response.data.chart.result[0];
    const meta = result.meta;
    const quote = result.indicators.quote[0];

    // Calculate price change
    const currentPrice = meta.regularMarketPrice || meta.previousClose;
    const previousClose = meta.previousClose || meta.chartPreviousClose;
    const change = currentPrice - previousClose;
    const changePercent = (change / previousClose) * 100;

    const stockData = {
      symbol: symbol.replace('.NS', ''),
      fullSymbol: fullSymbol,
      name: meta.longName || meta.shortName || symbol,
      currentPrice: currentPrice.toFixed(2),
      previousClose: previousClose.toFixed(2),
      change: change.toFixed(2),
      changePercent: changePercent.toFixed(2),
      dayHigh: (meta.regularMarketDayHigh || 0).toFixed(2),
      dayLow: (meta.regularMarketDayLow || 0).toFixed(2),
      volume: meta.regularMarketVolume || 0,
      marketCap: meta.marketCap || 0,
      fiftyTwoWeekHigh: (meta.fiftyTwoWeekHigh || 0).toFixed(2),
      fiftyTwoWeekLow: (meta.fiftyTwoWeekLow || 0).toFixed(2),
      currency: meta.currency || 'INR',
      exchange: meta.exchangeName || 'NSE',
      lastUpdated: new Date(meta.regularMarketTime * 1000).toISOString()
    };

    // Cache for 5 seconds (for near real-time updates)
    await setCache(cacheKey, stockData, 5);
    
    console.log(`✓ Stock data for ${symbol}: ₹${stockData.currentPrice} (${stockData.changePercent}%)`);
    res.json(stockData);

  } catch (error) {
    console.error('Stock fetch error:', error.message);
    res.status(500).json({ error: 'Failed to fetch stock data', message: error.message });
  }
});

// Get historical data for charts
app.get('/api/history/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params;
    const { range = '1d', interval = '1m' } = req.query;
    const fullSymbol = symbol.endsWith('.NS') ? symbol : `${symbol}.NS`;

    const historyUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${fullSymbol}?range=${range}&interval=${interval}`;
    
    const response = await axios.get(historyUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });

    const result = response.data.chart.result[0];
    const timestamps = result.timestamp;
    const quote = result.indicators.quote[0];

    const history = timestamps.map((timestamp, index) => ({
      timestamp: timestamp * 1000, // Convert to milliseconds
      date: new Date(timestamp * 1000).toISOString(),
      open: quote.open[index],
      high: quote.high[index],
      low: quote.low[index],
      close: quote.close[index],
      volume: quote.volume[index]
    })).filter(item => item.close !== null); // Remove null values

    res.json({
      symbol: symbol.replace('.NS', ''),
      range,
      interval,
      data: history
    });

  } catch (error) {
    console.error('History fetch error:', error.message);
    res.status(500).json({ error: 'Failed to fetch historical data', message: error.message });
  }
});

// Get popular NSE stocks
app.get('/api/trending', async (req, res) => {
  try {
    const popularStocks = [
      'RELIANCE.NS',
      'TCS.NS',
      'HDFCBANK.NS',
      'INFY.NS',
      'ICICIBANK.NS',
      'HINDUNILVR.NS',
      'ITC.NS',
      'SBIN.NS',
      'BHARTIARTL.NS',
      'KOTAKBANK.NS'
    ];

    const stockPromises = popularStocks.map(async (symbol) => {
      try {
        const quoteUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}`;
        const response = await axios.get(quoteUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          }
        });

        const meta = response.data.chart.result[0].meta;
        const currentPrice = meta.regularMarketPrice || meta.previousClose;
        const previousClose = meta.previousClose;
        const change = currentPrice - previousClose;
        const changePercent = (change / previousClose) * 100;

        return {
          symbol: symbol.replace('.NS', ''),
          name: meta.shortName || symbol,
          currentPrice: currentPrice.toFixed(2),
          change: change.toFixed(2),
          changePercent: changePercent.toFixed(2)
        };
      } catch (err) {
        return null;
      }
    });

    const results = await Promise.all(stockPromises);
    const trending = results.filter(stock => stock !== null);

    res.json(trending);

  } catch (error) {
    console.error('Trending fetch error:', error.message);
    res.status(500).json({ error: 'Failed to fetch trending stocks', message: error.message });
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ 
    status: 'OK', 
    timestamp: new Date().toISOString(),
    cache: redisClient ? 'enabled' : 'disabled'
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`
╔════════════════════════════════════════════╗
║   NSE Stock Tracker API Server Running    ║
║   Port: ${PORT}                              ║
║   Cache: ${redisClient ? 'Redis Enabled' : 'Disabled'}              ║
╚════════════════════════════════════════════╝

Available Endpoints:
  GET  /api/search?query=RELI        - Search stocks
  GET  /api/stock/:symbol            - Get stock details
  GET  /api/history/:symbol          - Get historical data
  GET  /api/trending                 - Get popular stocks
  GET  /health                       - Health check
  `);
});

module.exports = app;
