export interface WorkerTransport<Input, Output> {
  request(input: Input): Promise<Output>;
  dispose(): void;
}

export interface WorkerTransportOptions<Input, Output, WorkerHandle> {
  workerFactory?: () => WorkerHandle;
  mainThreadFallback: (input: Input) => Output | Promise<Output>;
}
