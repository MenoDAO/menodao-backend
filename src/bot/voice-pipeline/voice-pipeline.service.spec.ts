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
    { languageConfidence: 0.7 },
    { confidence: 0.65 },
    { words: [{ confidence: 0.72 }] },
    {
      words: Array.from({ length: 10 }, (_, index) => ({
        confidence: index < 3 ? 0.4 : 0.8,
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
});
