import request from 'supertest';
import { ZodError } from 'zod';
import express from 'express';
import configRouter from './config.route';
import { configService } from '../../services/config.service';

const app = express();
app.use(express.json());
app.use('/api/config', configRouter);

jest.mock('../../services/config.service', () => {
  const mockService = {
    getConfig: jest.fn(),
      getUiConfig: jest.fn(),
    getHistory: jest.fn(),
    updateConfig: jest.fn(),
    updateUiConfig: jest.fn(),
    rollbackToVersion: jest.fn(),
  };
  return {
    __esModule: true,
    configService: mockService,
    default: mockService,
  };
});

describe('Config API Routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /api/config', () => {
    it('should return the current configuration', async () => {
      const mockConfig = { JWT_SECRET: 'test' };
      (configService.getConfig as jest.Mock).mockReturnValue(mockConfig);

      const response = await request(app).get('/api/config');
      expect(response.status).toBe(200);
      expect(response.body.data).toEqual(mockConfig);
    });
  });

  describe('GET /api/config/ui', () => {
    it('should return the current UI configuration', async () => {
      const mockUiConfig = { brandName: 'AnchorPoint', primaryColor: '#3b82f6' };
      (configService.getUiConfig as jest.Mock).mockReturnValue(mockUiConfig);

      const response = await request(app).get('/api/config/ui');
      expect(response.status).toBe(200);
      expect(response.body.data).toEqual(mockUiConfig);
    });
  });

  describe('POST /api/config', () => {
    it('should update configuration successfully', async () => {
      const newConfig = { JWT_SECRET: 'new' };
      (configService.updateConfig as jest.Mock).mockResolvedValue({ version: 2 });

      const response = await request(app)
        .post('/api/config')
        .send(newConfig);

      expect(response.status).toBe(200);
      expect(response.body.data.version).toBe(2);
      expect(configService.updateConfig).toHaveBeenCalledWith(newConfig, expect.any(Object));
    });

    it('should handle validation errors', async () => {
      const error = new ZodError([
        { code: 'custom', path: ['WEBHOOK_TIMEOUT_MS'], message: 'Required', input: undefined },
      ]);
      (configService.updateConfig as jest.Mock).mockRejectedValue(error);

      const response = await request(app)
        .post('/api/config')
        .send({});

      expect(response.status).toBe(400);
      expect(response.body.status).toBe('error');
      expect(response.body.message).toBe('Validation failed');
    });
  });

  describe('POST /api/config/ui', () => {
    it('should update UI configuration successfully', async () => {
      const newUiConfig = { brandName: 'New Anchor', primaryColor: '#0f766e' };
      (configService.updateUiConfig as jest.Mock).mockResolvedValue({ version: 4 });
      (configService.getUiConfig as jest.Mock).mockReturnValue(newUiConfig);

      const response = await request(app)
        .post('/api/config/ui')
        .send(newUiConfig);

      expect(response.status).toBe(200);
      expect(response.body.data.version).toBe(4);
      expect(response.body.data.ui).toEqual(newUiConfig);
      expect(configService.updateUiConfig).toHaveBeenCalledWith(newUiConfig, expect.any(Object));
    });
  });

  describe('POST /api/config/rollback/:version', () => {
    it('should rollback configuration', async () => {
      (configService.rollbackToVersion as jest.Mock).mockResolvedValue({ version: 3 });

      const response = await request(app).post('/api/config/rollback/1');
      expect(response.status).toBe(200);
      expect(response.body.data.version).toBe(3);
      expect(configService.rollbackToVersion).toHaveBeenCalledWith(1, expect.any(Object));
    });

    it('should return 400 for invalid version format', async () => {
      const response = await request(app).post('/api/config/rollback/abc');
      expect(response.status).toBe(400);
    });
  });
});
