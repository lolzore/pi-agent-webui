/* Browser/Electron APIs the page uses that are not in the default DOM lib. */
declare const scheduler: any;
declare const SpeechRecognition: any;
declare const webkitSpeechRecognition: any;

interface Window {
  piDesktop?: any;
  webkitAudioContext?: typeof AudioContext;
  webkitSpeechRecognition?: any;
  SpeechRecognition?: any;
  showSaveFilePicker?: (options?: any) => Promise<any>;
}
