declare module 'melipayamak' {
  export interface MelipayamakRestSmsClient {
    send(to: string, from: string, text: string, isFlash?: boolean): Promise<unknown>;
    sendByBaseNumber(text: string, to: string, bodyId: number | string): Promise<unknown>;
    isDelivered(recId: string | number): Promise<unknown>;
    getCredit(): Promise<unknown>;
  }

  export default class MelipayamakApi {
    constructor(username: string, password: string);
    sms(method?: 'rest' | 'soap', type?: 'async' | 'sync'): MelipayamakRestSmsClient;
  }
}
