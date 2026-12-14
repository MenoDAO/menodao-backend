import { VoicePipelineService } from './voice-pipeline.service';

const swahiliTranscription = {
  text: 'Habari, nataka kujua saa za kazi za kliniki kesho',
  languageCode: 'sw',
  languageConfidence: 0.77,
  confidence: 0.697,
  words: Array.from({ length: 18 }, (_, index) => ({
    confidence: index < 3 ? 0.36 : 0.76,
  })),
};

function makePipeline(transcription: unknown) {
  return new VoicePipelineService(
    { clinic: { findMany: jest.fn().mockResolvedValue([]) } } as never,
    {} as never,
    { transcribeAudio: jest.fn().mockResolvedValue(transcription) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('voice transcription confidence', () => {
  it.each([
    { text: 'I want extraction', confidence: 0.68 },
    {
      text: 'I want extraction',
      confidence: 0.92,
      words: [{ confidence: 0.31 }],
    },
    { text: 'I want extraction' },
    { text: 'um...', confidence: 0.98 },
  ])('asks for a fresh message before routing %j', async (transcription) => {
    const service = makePipeline(transcription);
    const route = jest.spyOn(service, 'processTextPipeline');
    const result = await service.processVoicePipeline(
      Buffer.from('test audio'),
    );

    expect(result.error).toBe('LOW_CONFIDENCE_TRANSCRIPTION');
    expect(result.patientMessage).toContain('send a clearer recording');
    expect(result.transcript).toBe('');
    expect(route).not.toHaveBeenCalled();
  });

  it('routes a Swahili voice note with strong language and word evidence', async () => {
    const service = makePipeline(swahiliTranscription);
    const route = jest.spyOn(service, 'processTextPipeline').mockResolvedValue({
      intakeUuid: 'test',
      senderPhone: 'simulator-user',
      transcript: swahiliTranscription.text,
      intent: 'GENERAL_CONVERSATION',
      intentConfidence: 1,
      patientMessage: 'Asante kwa ujumbe wako.',
      status: 'completed',
    });
    const result = await service.processVoicePipeline(Buffer.from('test audio'));

    expect(result.status).toBe('completed');
    expect(route).toHaveBeenCalledWith(
      swahiliTranscription.text,
      expect.any(String),
      expect.any(String),
      'sw',
      expect.any(String),
      undefined,
      true,
    );
  });

  it.each([
    { confidence: 0.59 },
    { words: [{ confidence: 0.72 }] },
    {
      words: Array.from({ length: 10 }, (_, index) => ({
        confidence: index < 3 ? 0.4 : 0.71,
      })),
    },
  ])('still rejects weak Swahili transcription evidence %j', async (override) => {
    const service = makePipeline({ ...swahiliTranscription, ...override });
    const route = jest.spyOn(service, 'processTextPipeline');
    const result = await service.processVoicePipeline(
      Buffer.from('test audio'),
      'simulator-user',
      undefined,
      'en',
    );

    expect(result.error).toBe('LOW_CONFIDENCE_TRANSCRIPTION');
    expect(result.patientMessage).toContain('Unaweza kuandika');
    expect(route).not.toHaveBeenCalled();
  });

  it.each([
    { confidence: 0.6, languageCode: 'en', expected: 'around 0:04–0:06' },
    { confidence: 0.65, languageCode: 'sw', expected: 'kati ya 0:04–0:06' },
  ])('asks about the uncertain slice without routing at $confidence', async (testCase) => {
    const service = makePipeline({
      ...swahiliTranscription,
      languageCode: testCase.languageCode,
      confidence: testCase.confidence,
      words: [
        { start: 0, end: 600, confidence: 0.86 },
        { start: 900, end: 1500, confidence: 0.84 },
        { start: 4100, end: 4700, confidence: 0.49 },
        { start: 4800, end: 5300, confidence: 0.62 },
        { start: 6000, end: 6420, confidence: 0.76 },
      ],
    });
    const route = jest.spyOn(service, 'processTextPipeline');
    const result = await service.processVoicePipeline(Buffer.from('test audio'));

    expect(result.error).toBe('PARTIAL_TRANSCRIPTION');
    expect(result.patientMessage).toContain(testCase.expected);
    expect(result.transcript).toBe('');
    expect(route).not.toHaveBeenCalled();
  });

  it('asks only for the main point when unclear words span the recording', async () => {
    const service = makePipeline({
      ...swahiliTranscription,
      languageCode: 'en',
      confidence: 0.65,
      words: [
        { start: 0, end: 600, confidence: 0.52 },
        { start: 900, end: 1500, confidence: 0.84 },
        { start: 4100, end: 4700, confidence: 0.82 },
        { start: 9500, end: 10700, confidence: 0.59 },
      ],
    });
    const route = jest.spyOn(service, 'processTextPipeline');
    const result = await service.processVoicePipeline(Buffer.from('test audio'));

    expect(result.error).toBe('PARTIAL_TRANSCRIPTION');
    expect(result.patientMessage).toContain('repeat or type the main thing');
    expect(route).not.toHaveBeenCalled();
  });

});
